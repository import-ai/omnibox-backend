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
  const manager = { transaction: jest.fn(), update: jest.fn() };
  manager.transaction.mockImplementation((callback) => callback(manager));
  const dataSource = { manager };
  const socialService = {
    getState: jest.fn().mockResolvedValue({
      nonce: 'nonce-1',
      redirectUrl: 'https://omnibox.pro/callback',
    }),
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
  return { service, manager, userService };
}

describe('AppleService new-user registration namespace', () => {
  afterEach(() => jest.restoreAllMocks());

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
      ),
    ).resolves.toMatchObject({ id: 'user-1' });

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
  });
});
