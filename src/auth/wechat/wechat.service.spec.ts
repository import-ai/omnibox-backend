import { ConfigService } from '@nestjs/config';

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
  };
  const namespaceService = {
    createUserNamespace: jest.fn().mockResolvedValue({ id: 'ns-1' }),
  };
  const manager = {
    transaction: jest.fn(),
    update: jest.fn(),
    query: jest.fn(),
  };
  manager.transaction.mockImplementation((callback) => callback(manager));
  const dataSource = { manager };
  const socialService = {
    getState: jest.fn().mockResolvedValue({
      type: 'open_weixin',
      redirectUrl: 'https://omnibox.pro/callback',
    }),
    claimRegistrationInvite: jest.fn().mockResolvedValue('000018'),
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

  it('keeps the invite available when WeChat rejects authorization', async () => {
    const { service, manager, socialService } = build();
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json({ errcode: 40029 }));
    await expect(
      service.handleCallback('invalid', 'state-1', '', 'zh'),
    ).rejects.toThrow();
    expect(socialService.claimRegistrationInvite).not.toHaveBeenCalled();
    expect(manager.transaction).not.toHaveBeenCalled();
  });

  it('records the personal namespace on a web callback sign-up', async () => {
    const { service, manager } = build();
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(wechatOAuthResponses()[0])
      .mockResolvedValueOnce(wechatOAuthResponses()[1]);

    await expect(
      service.handleCallback('code-1', 'state-1', '', 'zh'),
    ).resolves.toMatchObject({ id: 'user-1', access_token: 'jwt-1' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(manager.query).toHaveBeenCalledWith(
      "SELECT set_config('omnibox.registration_invite_code', $1, true)",
      ['000018'],
    );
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
      service.nativeLogin('code-1', 'ios', 'zh', '000018'),
    ).resolves.toMatchObject({
      id: 'user-1',
      is_new_user: true,
      access_token: 'jwt-1',
    });
    expect(manager.query).toHaveBeenCalledWith(
      "SELECT set_config('omnibox.registration_invite_code', $1, true)",
      ['000018'],
    );
    expect(manager.update).toHaveBeenCalledWith(expect.anything(), 'user-1', {
      registrationNamespaceId: 'ns-1',
    });
  });

  it('records the personal namespace on a mini-program sign-up', async () => {
    const { service, manager } = build();
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        Response.json({ openid: 'mini-openid', unionid: 'mini-unionid' }),
      );

    await expect(
      service.miniProgramLogin('code-1', 'zh', '000018'),
    ).resolves.toMatchObject({ id: 'user-1', access_token: 'jwt-1' });
    expect(manager.query).toHaveBeenCalledWith(
      "SELECT set_config('omnibox.registration_invite_code', $1, true)",
      ['000018'],
    );
    expect(manager.update).toHaveBeenCalledWith(expect.anything(), 'user-1', {
      registrationNamespaceId: 'ns-1',
    });
  });

  it('uses the initial QR state when a different device completes mini-program login', async () => {
    const { service, manager, socialService } = build();
    const state = { type: 'weixin', registrationInviteCode: '000018' };
    socialService.getState.mockResolvedValue(state);
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        Response.json({ openid: 'mini-openid', unionid: 'mini-unionid' }),
      );

    await expect(
      service.completeMiniProgramState('qr-state', 'code-1', 'zh'),
    ).resolves.toMatchObject({
      id: 'user-1',
      is_new_user: true,
    });
    expect(socialService.claimRegistrationInvite).toHaveBeenCalledWith(
      'qr-state',
      state,
      'mini-unionid',
    );
    expect(manager.query).toHaveBeenCalledWith(
      "SELECT set_config('omnibox.registration_invite_code', $1, true)",
      ['000018'],
    );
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
    ).resolves.toMatchObject({ id: 'user-old' });
    expect(manager.update).not.toHaveBeenCalled();
    expect(manager.query).not.toHaveBeenCalled();
  });
});
