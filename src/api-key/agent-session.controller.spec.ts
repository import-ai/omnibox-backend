import { ConfigService } from '@nestjs/config';
import { Request } from 'express';

import { AgentSessionController } from './agent-session.controller';
import { APIKeyPermissionTarget, APIKeyPermissionType } from './api-key.entity';
import { APIKeyService } from './api-key.service';
jest.mock('./api-key.service', () => ({ APIKeyService: class {} }));
const url = process.env.AGENT_TEST_REDIS;
(url ? describe : describe.skip)('agent session integration', () => {
  const create = jest
    .fn()
    .mockResolvedValue({ id: 'fake', value: 'test-only' });
  const controller = new AgentSessionController(
    new ConfigService({ OBB_REDIS_URL: url }),
    {
      create,
      findOne: jest.fn().mockResolvedValue({ value: 'test-only' }),
    } as unknown as APIKeyService,
  );
  afterAll(() => controller.onModuleDestroy());
  async function begin() {
    const { login_url, confirm_code, session_id, poll_token } =
      await controller.start({ ip: '192.0.2.80' } as Request);
    expect(login_url).not.toContain(poll_token);
    const auth_code = login_url.split('=')[1];
    expect(await controller.info(auth_code)).toEqual({
      status: 'pending',
      confirm_code,
    });
    const approve = (approve = true) =>
      controller.decide('user', {
        auth_code,
        approve,
        namespace_id: 'ns',
        attrs: {
          root_resource_id: 'personal',
          resource_scope: 'resource',
          permissions: [
            {
              target: APIKeyPermissionTarget.RESOURCES,
              permissions: [APIKeyPermissionType.READ],
            },
          ],
        },
      });
    const take = () => controller.take(session_id, poll_token);
    return { approve, take, session_id };
  }
  it('issues once and delivers once without exposing credentials on the browser', async () => {
    const { approve, take, session_id } = await begin();
    expect(await take()).toEqual({ status: 'pending' });
    await expect(controller.take(session_id, 'a'.repeat(64))).rejects.toThrow();
    const responses = await Promise.all([approve(), approve()]);
    expect(JSON.stringify(responses)).not.toContain('test-only');
    expect(create).toHaveBeenCalledTimes(1);
    expect(responses.map((r) => r.status).sort()).toEqual([
      'approved',
      'processed',
    ]);
    const replies = await Promise.all([take(), take(), take()]);
    expect(replies.filter((r) => 'api_key' in r)).toEqual([
      { status: 'approved', api_key: 'test-only' },
    ]);
    expect(await take()).toEqual({ status: 'consumed' });
  }, 15000);
  it('expires an exhausted pending session without issuing a key', async () => {
    const { take, approve } = await begin();
    await Promise.all(Array.from({ length: 120 }, () => take()));
    expect(await take()).toEqual({ status: 'expired' });
    expect(await approve()).toEqual({ status: 'expired' });
  }, 15000);
  it('cannot approve a denied session', async () => {
    const { approve, take } = await begin();
    await approve(false);
    await approve();
    expect(await take()).toEqual({ status: 'denied' });
    expect(await controller.take('f'.repeat(64), 'b'.repeat(64))).toEqual({
      status: 'expired',
    });
  }, 15000);
});
