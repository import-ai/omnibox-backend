import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import Redis from 'ioredis';

import { AgentSessionController } from './agent-session.controller';
import { APIKeyPermissionTarget, APIKeyPermissionType } from './api-key.entity';
import { APIKeyService } from './api-key.service';

jest.mock('./api-key.service', () => ({ APIKeyService: class {} }));

function createFakeRedis() {
  const store = new Map<string, Record<string, string>>();
  const counters = new Map<string, number>();
  const fake = {
    on: jest.fn(),
    disconnect: jest.fn(),
    multi() {
      const ops: Array<() => void> = [];
      const chain = {
        hset(key: string, fields: Record<string, string>) {
          ops.push(() => {
            store.set(key, { ...(store.get(key) ?? {}), ...fields });
          });
          return chain;
        },
        expire() {
          return chain;
        },
        exec() {
          ops.forEach((op) => op());
          return Promise.resolve(ops.map(() => [null, 'OK']));
        },
      };
      return chain;
    },
    hmget(key: string, ...fields: string[]) {
      const entry = store.get(key);
      return Promise.resolve(fields.map((f) => entry?.[f] ?? null));
    },
    eval(script: string, _numKeys: number, key: string, ...args: string[]) {
      if (script.includes("'incr'")) {
        const next = (counters.get(key) ?? 0) + 1;
        counters.set(key, next);
        return Promise.resolve(next);
      }
      const entry = store.get(key);
      if (script.includes('local state')) {
        if (!entry?.status) return Promise.resolve(['expired']);
        if (entry.proof !== args[0]) return Promise.resolve(['invalid']);
        if (entry.status === 'issuing') return Promise.resolve(['pending']);
        if (entry.status !== 'approved') return Promise.resolve([entry.status]);
        return Promise.resolve(['approved', entry.key_id ?? '']);
      }
      if (script.includes('hdel')) {
        if (entry?.status !== 'approved' || entry.proof !== args[0])
          return Promise.resolve(0);
        delete entry.key_id;
        entry.status = 'consumed';
        return Promise.resolve(1);
      }
      if (!entry || entry.status !== args[0]) return Promise.resolve(0);
      entry.status = args[1];
      if (args[2]) entry.key_id = args[2];
      return Promise.resolve(1);
    },
  };
  return fake as unknown as Redis;
}

describe('AgentSessionController', () => {
  function setup() {
    const create = jest
      .fn()
      .mockResolvedValue({ id: 'key-1', value: 'sk-test' });
    const findOne = jest.fn().mockResolvedValue({ value: 'sk-test' });
    const remove = jest.fn().mockResolvedValue(undefined);
    const controller = new AgentSessionController(
      new ConfigService({ OBB_REDIS_URL: 'redis://fake' }),
      { create, findOne, delete: remove } as unknown as APIKeyService,
    );
    (controller as unknown as { client: Redis }).client = createFakeRedis();
    return { controller, create, findOne, remove };
  }

  async function begin(controller: AgentSessionController, ip = '192.0.2.10') {
    const started = await controller.start({ ip } as Request);
    expect(started.login_url).not.toContain(started.poll_token);
    const authCode = started.login_url.split('=')[1];
    expect(await controller.info({ auth_code: authCode })).toEqual({
      status: 'pending',
      confirm_code: started.confirm_code,
    });
    const decide = (approve = true) =>
      controller.decide(
        'user-1',
        approve
          ? {
              auth_code: authCode,
              approve: true,
              namespace_id: 'ns-1',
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
            }
          : { auth_code: authCode, approve: false },
      );
    const poll = () =>
      controller.take({
        session_id: started.session_id,
        poll_token: started.poll_token,
      });
    return { decide, poll, started };
  }

  it('issues once and delivers once without exposing credentials to browser', async () => {
    const { controller, create } = setup();
    const { decide, poll, started } = await begin(controller);

    expect(await poll()).toEqual({ status: 'pending' });
    await expect(
      controller.take({
        session_id: started.session_id,
        poll_token: 'a'.repeat(64),
      }),
    ).rejects.toThrow();

    const responses = await Promise.all([decide(), decide()]);
    expect(JSON.stringify(responses)).not.toContain('sk-test');
    expect(create).toHaveBeenCalledTimes(1);
    expect(responses.map((r) => r.status).sort()).toEqual([
      'approved',
      'processed',
    ]);

    const replies = await Promise.all([poll(), poll(), poll()]);
    expect(replies.filter((r) => 'api_key' in r)).toEqual([
      { status: 'approved', api_key: 'sk-test' },
    ]);
    expect(await poll()).toEqual({ status: 'consumed' });
  });

  it('returns only the env assignment once and preserves non-success states', async () => {
    const { controller } = setup();
    const [link, code, body] = (
      await controller.startText({ ip: '192.0.2.3' } as Request)
    )
      .trim()
      .split('\n');
    const proof = JSON.parse(body);
    expect(link).not.toContain(proof.poll_token);
    expect(code).toMatch(/^[A-F0-9]{4}-[A-F0-9]{4}$/);
    expect(await controller.takeEnv(proof)).toBe('pending\n');
    const { decide, started } = await begin(controller);
    await decide();
    expect(await controller.takeEnv(started)).toBe(
      'OMNIBOX_OPEN_API_KEY=sk-test\n',
    );
    expect(await controller.takeEnv(started)).toBe('consumed\n');
  });

  it('keeps approved key deliverable when findOne fails transiently', async () => {
    const { controller, findOne } = setup();
    const { decide, poll } = await begin(controller);
    await decide(true);

    findOne.mockRejectedValueOnce(new Error('db blip'));
    await expect(poll()).rejects.toThrow('db blip');
    expect(await poll()).toEqual({ status: 'approved', api_key: 'sk-test' });
    expect(await poll()).toEqual({ status: 'consumed' });
  });

  it('lets an early reply continue after explicit approval', async () => {
    const { controller } = setup();
    const { decide, poll } = await begin(controller);
    expect(await poll()).toEqual({ status: 'pending' });
    await decide(true);
    expect(await poll()).toEqual({ status: 'approved', api_key: 'sk-test' });
  });

  it('cannot approve a denied session', async () => {
    const { controller } = setup();
    const { decide, poll } = await begin(controller);
    await decide(false);
    await decide(true);
    expect(await poll()).toEqual({ status: 'denied' });
  });

  it('rate limits start independently per client IP', async () => {
    const { controller } = setup();
    for (let i = 0; i < 20; i++) {
      await controller.start({ ip: '198.51.100.7' } as Request);
    }
    await expect(
      controller.start({ ip: '198.51.100.7' } as Request),
    ).rejects.toThrow('Too many requests');
  });
});
