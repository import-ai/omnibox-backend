import { ConfigService } from '@nestjs/config';
import * as appleSignin from 'apple-signin-auth';

import { AppleService } from './apple.service';

jest.mock('apple-signin-auth', () => ({
  verifyIdToken: jest.fn(),
}));

function build() {
  const jwtService = { sign: jest.fn().mockReturnValue('jwt-1') };
  const userService = {
    findByLoginId: jest.fn().mockResolvedValue(null),
    findByEmail: jest.fn().mockResolvedValue(null),
    createUserBinding: jest.fn().mockResolvedValue({
      id: 'user-1',
      username: 'alice',
      email: 'alice@example.com',
    }),
    bindingExistUser: jest.fn(),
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
      type: 'apple',
      nonce: 'nonce-1',
      redirectUrl: 'https://omnibox.pro/callback',
    }),
    claimRegistrationInvite: jest.fn().mockResolvedValue('000018'),
    updateState: jest.fn().mockResolvedValue(undefined),
    getValidUsername: jest.fn().mockResolvedValue('alice'),
    formatName: jest.fn().mockReturnValue('alice'),
  };
  const config = {
    OBB_APPLE_CLIENT_ID: 'apple-client',
    OBB_APPLE_MOBILE_CLIENT_ID: 'apple-mobile-client',
    OBB_APPLE_REDIRECT_URI: 'https://omnibox.pro/callback',
  };
  const configService = {
    get: jest.fn((key: string, fallback?: string) => config[key] ?? fallback),
  } as unknown as ConfigService;
  const service = new AppleService(
    configService,
    jwtService as never,
    userService as never,
    namespaceService as never,
    dataSource as never,
    { t: (key: string) => key } as never,
    socialService as never,
  );
  return { service, manager, userService, socialService };
}

describe('AppleService new-user registration namespace', () => {
  afterEach(() => jest.restoreAllMocks());

  it('keeps the invite available when Apple rejects the token', async () => {
    const { service, manager, socialService } = build();
    jest
      .mocked(appleSignin.verifyIdToken)
      .mockRejectedValueOnce(new Error('Invalid token'));
    await expect(
      service.handleCallback('invalid', 'state-1', undefined, '', 'zh'),
    ).rejects.toThrow();
    expect(socialService.claimRegistrationInvite).not.toHaveBeenCalled();
    expect(manager.transaction).not.toHaveBeenCalled();
  });

  it('records the personal namespace on a web sign-up', async () => {
    const { service, manager } = build();
    jest.mocked(appleSignin.verifyIdToken).mockResolvedValue({
      sub: 'apple-sub',
      email: 'alice@example.com',
      email_verified: 'true',
    } as never);

    await expect(
      service.handleCallback('id-token', 'state-1', undefined, '', 'zh'),
    ).resolves.toMatchObject({ id: 'user-1' });

    expect(manager.query).toHaveBeenCalledWith(
      "SELECT set_config('omnibox.registration_invite_code', $1, true)",
      ['000018'],
    );
    expect(manager.update).toHaveBeenCalledWith(expect.anything(), 'user-1', {
      registrationNamespaceId: 'ns-1',
    });
  });

  it('records the personal namespace on a mobile sign-up', async () => {
    const { service, manager } = build();
    jest.mocked(appleSignin.verifyIdToken).mockResolvedValue({
      sub: 'apple-sub',
      email: 'alice@example.com',
      email_verified: 'true',
    } as never);

    await expect(
      service.handleMobileCallback(
        'identity-token',
        'authorization-code',
        undefined,
        'alice',
        undefined,
        'zh',
        '000018',
      ),
    ).resolves.toMatchObject({ id: 'user-1' });

    expect(manager.query).toHaveBeenCalledWith(
      "SELECT set_config('omnibox.registration_invite_code', $1, true)",
      ['000018'],
    );
    expect(manager.update).toHaveBeenCalledWith(expect.anything(), 'user-1', {
      registrationNamespaceId: 'ns-1',
    });
  });

  it('does not record a namespace for an existing web user', async () => {
    const { service, manager, userService } = build();
    jest.mocked(appleSignin.verifyIdToken).mockResolvedValue({
      sub: 'apple-sub',
      email: 'alice@example.com',
      email_verified: 'true',
    } as never);
    userService.findByLoginId.mockResolvedValue({
      id: 'user-old',
      username: 'old',
      email: 'old@example.com',
    });

    await expect(
      service.handleCallback('id-token', 'state-1', undefined, '', 'zh'),
    ).resolves.toMatchObject({ id: 'user-old' });
    expect(manager.update).not.toHaveBeenCalled();
    expect(manager.query).not.toHaveBeenCalled();
  });
});
