import { I18nService } from 'nestjs-i18n';
import { APIKeyService } from 'omniboxd/api-key/api-key.service';
import { Applications } from 'omniboxd/applications/applications.entity';
import { NamespacesService } from 'omniboxd/namespaces/namespaces.service';
import { Repository } from 'typeorm';

import { BotBase } from './bot-base';

class TestBot extends BotBase {
  public static readonly appId = 'wechat_clawbot';

  getAttrs(): Promise<{ key: string } & Record<string, any>> {
    return Promise.resolve({ key: 'generated' });
  }
}

describe('BotBase.callback', () => {
  let queryBuilder: {
    where: jest.Mock;
    andWhere: jest.Mock;
    getOne: jest.Mock;
  };
  let repository: { createQueryBuilder: jest.Mock; save: jest.Mock };
  let apiKeyService: { create: jest.Mock; findOne: jest.Mock };
  let namespacesService: { getPrivateRootId: jest.Mock };

  const createBot = () =>
    new TestBot(
      repository as unknown as Repository<Applications>,
      apiKeyService as unknown as APIKeyService,
      namespacesService as unknown as NamespacesService,
      { t: (key: string) => key } as unknown as I18nService,
    );

  const boundEntity = (overrides: Partial<Applications> = {}): Applications =>
    ({
      id: 'app-1',
      appId: 'wechat_clawbot',
      userId: 'user',
      namespaceId: 'ns',
      apiKeyId: 'api-key-id',
      attrs: { session_key: 'bind-A', account_id: 'acct' },
      ...overrides,
    }) as unknown as Applications;

  beforeEach(() => {
    queryBuilder = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
    };
    repository = {
      createQueryBuilder: jest.fn(() => queryBuilder),
      save: jest.fn((entity: Applications) => Promise.resolve(entity)),
    };
    apiKeyService = {
      create: jest
        .fn()
        .mockResolvedValue({ id: 'api-key-id', value: 'sk-new' }),
      findOne: jest
        .fn()
        .mockResolvedValue({ id: 'api-key-id', value: 'sk-current' }),
    };
    namespacesService = {
      getPrivateRootId: jest.fn().mockResolvedValue('root'),
    };
  });

  it('binds on the first callback and keeps the session key in attrs', async () => {
    const entity = boundEntity({
      apiKeyId: null,
      attrs: { key: '123456', session_key: 'bind-A' },
    });
    queryBuilder.getOne.mockResolvedValue(entity);

    const result = await createBot().callback({
      key: '123456',
      session_key: 'bind-A',
      account_id: 'acct',
    });

    expect(entity.attrs).toEqual({ session_key: 'bind-A', account_id: 'acct' });
    expect(entity.apiKeyId).toBe('api-key-id');
    expect(apiKeyService.create).toHaveBeenCalledTimes(1);
    expect(result.api_key.value).toBe('sk-new');
  });

  it('returns the bound application for a retried callback whose key was consumed', async () => {
    queryBuilder.getOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(boundEntity());

    const result = await createBot().callback({
      key: '123456',
      session_key: 'bind-A',
      account_id: 'acct',
    });

    expect(result.application.id).toBe('app-1');
    expect(result.application.api_key_id).toBe('api-key-id');
    expect(result.api_key.value).toBe('sk-current');
    expect(apiKeyService.create).not.toHaveBeenCalled();
    expect(apiKeyService.findOne).toHaveBeenCalledWith('api-key-id');
    expect(repository.save).not.toHaveBeenCalled();
    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      "attrs->>'session_key' = :sessionKey",
      { sessionKey: 'bind-A' },
    );
  });

  it('returns the bound application for a retried callback matched by primary_key', async () => {
    queryBuilder.getOne.mockResolvedValueOnce(null).mockResolvedValueOnce(
      boundEntity({
        attrs: { session_key: 'bind-A', primary_key: 'openid-1' },
      }),
    );

    const result = await createBot().callback({
      key: '123456',
      session_key: 'bind-A',
      primary_key: 'openid-1',
    });

    expect(result.application.id).toBe('app-1');
    expect(apiKeyService.findOne).toHaveBeenCalledWith('api-key-id');
  });

  it('rejects a retried callback that identifies a different account', async () => {
    queryBuilder.getOne.mockResolvedValueOnce(null).mockResolvedValueOnce(
      boundEntity({
        attrs: {
          session_key: 'bind-A',
          primary_key: 'openid-1',
          account_id: 'acct',
        },
      }),
    );

    await expect(
      createBot().callback({
        key: '123456',
        session_key: 'bind-A',
        primary_key: 'openid-1',
        account_id: 'other',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_VERIFY_CODE' });
    expect(apiKeyService.findOne).not.toHaveBeenCalled();
  });

  it('rejects a retried callback with no identity field', async () => {
    queryBuilder.getOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(boundEntity());

    await expect(
      createBot().callback({ key: '123456', session_key: 'bind-A' }),
    ).rejects.toMatchObject({ code: 'INVALID_VERIFY_CODE' });
    expect(apiKeyService.findOne).not.toHaveBeenCalled();
  });

  it('rejects a retried callback when the stored attrs have no identity field', async () => {
    queryBuilder.getOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(boundEntity({ attrs: { session_key: 'bind-A' } }));

    await expect(
      createBot().callback({
        key: '123456',
        session_key: 'bind-A',
        account_id: 'acct',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_VERIFY_CODE' });
    expect(apiKeyService.findOne).not.toHaveBeenCalled();
  });

  it('keeps the rejection when the session-matched application is not bound', async () => {
    queryBuilder.getOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(boundEntity({ apiKeyId: null }));

    await expect(
      createBot().callback({
        key: '123456',
        session_key: 'bind-A',
        account_id: 'acct',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_VERIFY_CODE' });
    expect(apiKeyService.findOne).not.toHaveBeenCalled();
  });

  it('keeps the rejection for a different or absent session key', async () => {
    queryBuilder.getOne.mockResolvedValue(null);

    await expect(
      createBot().callback({ key: '123456', session_key: 'bind-B' }),
    ).rejects.toMatchObject({ code: 'INVALID_VERIFY_CODE' });
    await expect(createBot().callback({ key: '123456' })).rejects.toMatchObject(
      { code: 'INVALID_VERIFY_CODE' },
    );
  });
});
