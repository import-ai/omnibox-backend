import { ConfigService } from '@nestjs/config';
import * as appleSignin from 'apple-signin-auth';
import {
  attempt,
  checkRegistrationRecovery,
  registrationFixture,
} from 'test/web-registration-fixture';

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
  const { cache, socialService } = registrationFixture();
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
  return { service, manager, userService, socialService, cache };
}

describe('AppleService new-user registration namespace', () => {
  afterEach(() => jest.restoreAllMocks());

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
    ).resolves.toMatchObject({ id: 'user-1', is_new_user: true });

    expect(manager.update).toHaveBeenCalledWith(expect.anything(), 'user-1', {
      registrationNamespaceId: 'ns-1',
    });
  });

  function webCallback() {
    const { service, manager, userService, socialService, cache } = build();
    jest.mocked(appleSignin.verifyIdToken).mockResolvedValue({
      sub: 'apple-sub',
      email: 'alice@example.com',
      email_verified: 'true',
    } as never);
    const callback = (userId = '', attemptId?: string) =>
      service.handleCallback(
        'id-token',
        'state-1',
        undefined,
        userId,
        'zh',
        attemptId,
      );
    return { callback, manager, userService, socialService, cache };
  }

  it('marks only the first web sign-up as new and caches the same result', async () => {
    const { callback, manager, userService, socialService } = webCallback();
    const result = await callback();
    expect(result).toMatchObject({
      id: 'user-1',
      access_token: 'jwt-1',
      is_new_user: true,
    });
    expect(socialService.updateState).toHaveBeenCalledWith(
      'state-1',
      expect.objectContaining({ userInfo: result }),
    );
    expect(manager.update).toHaveBeenCalledWith(expect.anything(), 'user-1', {
      registrationNamespaceId: 'ns-1',
    });

    userService.findByLoginId.mockResolvedValue({
      id: 'user-1',
      username: 'alice',
    });
    await expect(callback()).resolves.toMatchObject({
      id: 'user-1',
      is_new_user: false,
    });
    expect(userService.createUserBinding).toHaveBeenCalledTimes(1);
    expect(manager.update).toHaveBeenCalledTimes(1);
  });

  checkRegistrationRecovery('apple', webCallback);

  it.each([
    ['existing login', false, true],
    ['email match', false, false],
    ['first binding', true, false],
    ['repeated binding', true, true],
  ] as const)(
    'does not count %s as a web sign-up',
    async (_scenario, binding, bound) => {
      const { callback, manager, userService, socialService } = webCallback();
      const existing = { id: 'user-old', username: 'old' };
      if (bound) userService.findByLoginId.mockResolvedValue(existing);
      if (!binding && !bound)
        userService.findByEmail.mockResolvedValue(existing);
      userService.bindingExistUser.mockResolvedValue(existing);
      const result = await callback(binding ? existing.id : '', attempt);
      expect(result).not.toHaveProperty('registration_recovery_id');
      expect(result).toMatchObject({
        id: existing.id,
        is_new_user: false,
        ...(binding ? { isBinding: true } : {}),
      });
      expect(socialService.updateState).toHaveBeenCalledWith(
        'state-1',
        expect.objectContaining({ userInfo: result }),
      );
      expect(userService.createUserBinding).not.toHaveBeenCalled();
      expect(manager.update).not.toHaveBeenCalled();
    },
  );
});
