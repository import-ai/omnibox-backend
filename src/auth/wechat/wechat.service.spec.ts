import { ConfigService } from '@nestjs/config';
import { Transaction } from 'omniboxd/utils/transaction-utils';

import { WechatService } from './wechat.service';

function build() {
  const jwtService = { sign: jest.fn().mockReturnValue('jwt-1') };
  const userService = {
    findByLoginId: jest.fn().mockResolvedValue(null),
    createUserBinding: jest.fn().mockResolvedValue({
      id: 'user-1',
      username: 'alice',
    }),
    updateBindingMetadata: jest.fn(),
    updateUserBindingWhenMetadataEmpty: jest.fn(),
    bindingExistUser: jest.fn().mockResolvedValue({ id: 'user-old' }),
  };
  const namespaceService = {
    createUserNamespace: jest.fn().mockResolvedValue({ id: 'ns-1' }),
  };
  const manager = { transaction: jest.fn(), update: jest.fn() };
  manager.transaction.mockImplementation((callback) => callback(manager));
  const dataSource = { manager };
  const socialService = {
    getState: jest.fn().mockResolvedValue({
      type: 'open',
      redirectUrl: 'https://omnibox.pro/callback',
    }),
    generateState: jest.fn().mockResolvedValue('s'),
    deleteState: jest.fn(),
    updateState: jest.fn().mockResolvedValue(undefined),
    getValidUsername: jest.fn().mockResolvedValue('alice'),
  };
  const config = {
    OBB_WECHAT_APP_ID: 'wx-app',
    OBB_WECHAT_APP_SECRET: 'secret',
    OBB_OPEN_WECHAT_APP_ID: 'wx-open',
    OBB_OPEN_WECHAT_APP_SECRET: 'open-secret',
    OBB_WECHAT_APP_NATIVE_ID: 'wx-native',
    OBB_WECHAT_APP_NATIVE_SECRET: 'native-secret',
    OBB_MINI_PROGRAM_APP_ID: 'wx-mini',
    OBB_MINI_PROGRAM_APP_SECRET: 'mini-secret',
  };
  const configService = {
    get: jest.fn((key: string, fallback?: string) => config[key] ?? fallback),
  } as unknown as ConfigService;
  const service = new WechatService(
    configService,
    jwtService as never,
    userService as never,
    namespaceService as never,
    dataSource as never,
    { t: (key: string) => key } as never,
    socialService as never,
  );
  return { service, manager, userService, namespaceService, socialService };
}

function wechatOAuthResponses() {
  return [
    Response.json({ access_token: 'token-1', openid: 'openid-1' }),
    Response.json({
      unionid: 'unionid-1',
      nickname: 'alice',
      openid: 'openid-1',
    }),
  ];
}

describe('WechatService new-user registration namespace', () => {
  afterEach(() => jest.restoreAllMocks());

  it('records the personal namespace on a web callback sign-up', async () => {
    const { service, manager } = build();
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(wechatOAuthResponses()[0])
      .mockResolvedValueOnce(wechatOAuthResponses()[1]);

    await expect(
      service.handleCallback('code-1', 'state-1', '', 'zh'),
    ).resolves.toMatchObject({
      id: 'user-1',
      access_token: 'jwt-1',
      is_new_user: true,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(manager.update).toHaveBeenCalledWith(expect.anything(), 'user-1', {
      registrationNamespaceId: 'ns-1',
    });
  });

  it('records the personal namespace on a native sign-up', async () => {
    const { service, manager } = build();
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(wechatOAuthResponses()[0])
      .mockResolvedValueOnce(wechatOAuthResponses()[1]);

    await expect(
      service.nativeLogin('code-1', 'ios', 'zh'),
    ).resolves.toMatchObject({
      id: 'user-1',
      is_new_user: true,
      access_token: 'jwt-1',
    });
    expect(manager.update).toHaveBeenCalledWith(expect.anything(), 'user-1', {
      registrationNamespaceId: 'ns-1',
    });
  });

  it('records the personal namespace on a mini-program sign-up', async () => {
    const { service, manager } = build();
    const report = jest.fn();
    service.onH5Registration = report;
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        Response.json({ openid: 'mini-openid', unionid: 'mini-unionid' }),
      );

    await expect(
      service.miniProgramLogin('code-1', 'zh'),
    ).resolves.toStrictEqual({
      id: 'user-1',
      username: 'alice',
      access_token: 'jwt-1',
      is_new_user: true,
    });
    expect(report).not.toHaveBeenCalled();
    expect(manager.update).toHaveBeenCalledWith(expect.anything(), 'user-1', {
      registrationNamespaceId: 'ns-1',
    });
  });

  it('does not record a namespace for an existing user', async () => {
    const { service, manager, userService } = build();
    userService.findByLoginId.mockResolvedValue({
      id: 'user-old',
      username: 'old',
    });
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(wechatOAuthResponses()[0])
      .mockResolvedValueOnce(wechatOAuthResponses()[1]);

    await expect(
      service.handleCallback('code-1', 'state-1', '', 'zh'),
    ).resolves.toMatchObject({ id: 'user-old', is_new_user: false });
    expect(manager.update).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'does not treat binding as signup (already bound: %s)',
    async (bound) => {
      const { service, userService } = build();
      if (bound)
        userService.findByLoginId.mockResolvedValue({ id: 'user-old' });
      const [token, profile] = wechatOAuthResponses();
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(token)
        .mockResolvedValueOnce(profile);
      await expect(
        service.handleCallback('code-1', 'state-1', 'user-old'),
      ).resolves.toMatchObject({
        isBinding: true,
        is_new_user: false,
      });
    },
  );

  it.each([true, false])(
    'preserves mini-program signup status through retries and polling (new: %s)',
    async (isNew) => {
      const { service, userService, socialService } = build();
      socialService.getState.mockResolvedValue({ type: 'weixin' });
      if (!isNew)
        userService.findByLoginId.mockResolvedValue({
          id: 'user-1',
          username: 'alice',
        });
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(Response.json({ openid: 'mini-openid' }));
      const user = { id: 'user-1', access_token: 'jwt-1', is_new_user: isNew };
      await expect(
        service.completeMiniProgramState('state-1', 'code-1'),
      ).resolves.toEqual(user);
      const saved = socialService.updateState.mock.calls[0][1];
      socialService.getState.mockResolvedValue(
        JSON.parse(JSON.stringify(saved)),
      );
      await expect(
        service.completeMiniProgramState('state-1', 'code-1'),
      ).resolves.toEqual(user);
      await expect(service.checkState('state-1')).resolves.toEqual({
        status: 'success',
        user,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(socialService.deleteState).toHaveBeenCalledWith('state-1');
    },
  );

  it.each(['success', 'retry', 'offline', 'existing', 'slow'])(
    'binds H5 signup to its device state before polling: %s',
    async (mode) => {
      const { service, socialService, userService } = build();
      socialService.getState.mockResolvedValue({ type: 'weixin' });
      await service.authUrl(
        'h5',
        undefined,
        undefined,
        'device',
        '123456',
        'link',
      );
      const enroll = jest
        .fn()
        .mockResolvedValue({ requires_phone_binding: true });
      if (mode === 'slow') enroll.mockReturnValue(new Promise(() => {}));
      if (mode === 'retry') enroll.mockRejectedValueOnce(new Error('busy'));
      if (mode === 'offline') enroll.mockRejectedValue(new Error('offline'));
      if (mode === 'existing')
        userService.findByLoginId.mockResolvedValue({
          id: 'user-1',
          username: 'alice',
        });
      service.onH5Signup = enroll;
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(Response.json({ openid: 'mini-openid' }));
      await service.completeMiniProgramState('s', 'code', undefined, 'device');
      await service.completeMiniProgramState('s', 'code', undefined, 'device');
      if (mode === 'existing') {
        expect(enroll).not.toHaveBeenCalled();
        return;
      }
      expect(enroll).toHaveBeenCalledTimes(
        mode === 'success' || mode === 'slow' ? 1 : 2,
      );
      expect(enroll).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({ code: '123456', source: 'link' }),
      );
      await expect(service.checkState('s', 'other')).rejects.toThrow();
      const { user } = await service.checkState('s', 'device');
      expect(user?.invite).toEqual({
        code: '123456',
        source: 'link',
        result:
          mode === 'offline' || mode === 'slow'
            ? undefined
            : { requires_phone_binding: true },
      });
    },
  );

  it.each(['invite', 'organic', 'legacy', 'existing', 'disabled', 'failure'])(
    'queues a delegated registration before polling exactly once: %s',
    async (mode) => {
      const { service, socialService, userService, namespaceService } = build();
      socialService.getState.mockResolvedValue({ type: 'weixin' });
      const report = jest.fn().mockResolvedValue(mode !== 'disabled');
      if (mode === 'failure') report.mockRejectedValue(new Error('offline'));
      service.onH5Registration = report;
      const enroll = jest
        .fn()
        .mockRejectedValueOnce(new Error('retry'))
        .mockResolvedValue(null);
      service.onH5Signup = enroll;
      if (mode === 'existing')
        userService.findByLoginId.mockResolvedValue({
          id: 'user-1',
          username: 'alice',
        });
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(Response.json({ openid: 'mini-openid' }));
      await service.authUrl(
        'h5',
        undefined,
        undefined,
        'device',
        mode === 'organic' ? '' : '123456',
        'link',
        mode !== 'legacy',
        'register_page',
      );
      await expect(
        service.completeMiniProgramState('s', 'code', undefined, 'device'),
      ).resolves.toStrictEqual({
        id: 'user-1',
        access_token: 'jwt-1',
        is_new_user: mode !== 'existing',
      });
      const delegated = mode !== 'legacy' && mode !== 'existing';
      expect(report).toHaveBeenCalledTimes(delegated ? 1 : 0);
      if (delegated) {
        const signupTx = namespaceService.createUserNamespace.mock.calls[0][2];
        expect(report).toHaveBeenCalledWith(
          signupTx,
          'user-1',
          'register_page',
        );
      }
      const saved = JSON.parse(
        JSON.stringify(socialService.updateState.mock.calls.at(-1)[1]),
      );
      socialService.getState.mockResolvedValue(saved);
      await service.completeMiniProgramState('s', 'code', undefined, 'device');
      const { user } = await service.checkState('s', 'device');
      expect(report).toHaveBeenCalledTimes(delegated ? 1 : 0);
      expect(enroll).toHaveBeenCalledTimes(mode === 'existing' ? 0 : 2);
      expect(user?.is_new_user).toBe(mode !== 'existing');
      expect(user?.registration_reported === true).toBe(
        mode === 'invite' || mode === 'organic',
      );
    },
  );

  it.each([
    ['h5', 'device', true, 'login_page', 'login_page'],
    ['h5', 'device', true, 'unknown', undefined],
    ['h5', 'device', false, 'login_page', undefined],
    ['web', 'device', true, 'login_page', undefined],
    ['h5', undefined, true, 'login_page', undefined],
  ] as const)(
    'limits page context to delegated H5 sessions: %s %s %s %s',
    async (source, token, delegate, page, expected) => {
      const { service, socialService } = build();
      socialService.getState.mockResolvedValue({ type: 'weixin' });
      await service.authUrl(
        source,
        undefined,
        undefined,
        token,
        undefined,
        undefined,
        delegate,
        page,
      );
      const state = socialService.updateState.mock.calls[0][1];
      expect(state.registrationPageId).toBe(expected);
      expect(state.reportRegistration === true).toBe(
        source === 'h5' && !!token && delegate,
      );
    },
  );

  it('does not acknowledge or dispatch a registration on transaction rollback', async () => {
    const { service, socialService, manager } = build();
    socialService.getState.mockResolvedValue({ type: 'weixin' });
    await service.authUrl(
      'h5',
      undefined,
      undefined,
      'device',
      undefined,
      undefined,
      true,
    );
    socialService.updateState.mockClear();
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json({ openid: 'mini-openid' }));
    manager.transaction.mockImplementationOnce(async (callback) => {
      await callback(manager);
      throw new Error('rollback');
    });
    const dispatch = jest.fn();
    const report = jest.fn((tx: Transaction) => {
      tx.afterCommitHooks.push(dispatch);
      return Promise.resolve(true);
    });
    service.onH5Registration = report;
    await expect(
      service.completeMiniProgramState('s', 'code', undefined, 'device'),
    ).rejects.toThrow('rollback');
    expect(report).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(socialService.updateState).not.toHaveBeenCalled();
  });

  it('leaves reporting to the browser when no registration hook is installed', async () => {
    const { service, socialService } = build();
    socialService.getState.mockResolvedValue({ type: 'weixin' });
    await service.authUrl(
      'h5',
      undefined,
      undefined,
      'device',
      undefined,
      undefined,
      true,
    );
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json({ openid: 'mini-openid' }));
    await service.completeMiniProgramState('s', 'code', undefined, 'device');
    const { user } = await service.checkState('s', 'device');
    expect(user?.is_new_user).toBe(true);
    expect(user?.registration_reported).toBeUndefined();
  });

  it('does not infer signup from a legacy cached session', async () => {
    const { service, socialService } = build();
    const userInfo = { id: 'user-old', access_token: 'jwt-1' };
    socialService.getState.mockResolvedValue({ type: 'weixin', userInfo });
    await expect(
      service.completeMiniProgramState('state-1', 'code-1'),
    ).resolves.toEqual({ ...userInfo, is_new_user: false });
    await expect(service.checkState('state-1')).resolves.toEqual({
      status: 'success',
      user: { ...userInfo, is_new_user: false },
    });
  });
});
