import { ConfigService } from '@nestjs/config';
import { GoogleService } from 'omniboxd/auth/google/google.service';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { fetchWithRetry } from 'omniboxd/utils/fetch-with-retry';
import {
  attempt,
  checkRegistrationRecovery,
  registrationFixture,
} from 'test/web-registration-fixture';

jest.mock('omniboxd/utils/fetch-with-retry', () => ({
  fetchWithRetry: jest.fn(),
}));

describe('GoogleService', () => {
  it('uses the tokeninfo-specific base URL for mobile login', async () => {
    const config = {
      OBB_GOOGLE_IOS_CLIENT_ID: 'ios-client',
      OBB_GOOGLE_ANDROID_CLIENT_ID: 'android-client',
      OBB_GOOGLE_OAUTH_API_BASE_URL: 'http://api-proxy-server:3000',
      OBB_GOOGLE_TOKENINFO_API_BASE_URL: 'https://oauth2.googleapis.com',
    };
    const configService = {
      get: jest.fn((key: string, defaultValue: string) =>
        config[key as keyof typeof config] !== undefined
          ? config[key as keyof typeof config]
          : defaultValue,
      ),
    } as unknown as ConfigService;
    const jwtService = {
      sign: jest.fn().mockReturnValue('access-token'),
    };
    const userService = {
      findByLoginId: jest.fn().mockResolvedValue({
        id: 'user-id',
        username: 'username',
      }),
    };
    const i18n = { t: jest.fn() };
    const service = new GoogleService(
      configService,
      jwtService as never,
      userService as never,
      null as never,
      null as never,
      i18n as never,
      null as never,
    );
    jest.mocked(fetchWithRetry).mockResolvedValue(
      Response.json({
        sub: 'google-sub',
        email: 'user@example.com',
        email_verified: 'true',
        aud: 'ios-client',
      }),
    );

    await expect(service.handleMobileCallback('id-token')).resolves.toEqual({
      id: 'user-id',
      is_new_user: false,
      access_token: 'access-token',
    });
    expect(fetchWithRetry).toHaveBeenCalledWith(
      'https://oauth2.googleapis.com/tokeninfo',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }),
    );
    const [, options] = jest.mocked(fetchWithRetry).mock.calls[0];
    expect(options?.body).toBeInstanceOf(URLSearchParams);
    expect((options?.body as URLSearchParams).get('id_token')).toBe('id-token');
  });

  it('rejects mobile callback when no client IDs are configured (fail closed)', async () => {
    const configService = {
      get: jest.fn().mockReturnValue(''),
    } as unknown as ConfigService;
    const userService = {
      findByLoginId: jest.fn().mockResolvedValue({
        id: 'user-id',
        username: 'username',
      }),
    };
    const i18n = { t: jest.fn() };
    const service = new GoogleService(
      configService,
      {} as any,
      userService as never,
      null as any,
      null as any,
      i18n as never,
      null as any,
    );
    jest
      .mocked(fetchWithRetry)
      .mockResolvedValue(
        Response.json({ sub: 'sub', email: 'email', aud: 'other-client' }),
      );

    await expect(service.handleMobileCallback('id-token')).rejects.toThrow(
      AppException,
    );
  });

  it('rejects mobile callback when audience does not match allowed clients (mismatch)', async () => {
    const config = {
      OBB_GOOGLE_IOS_CLIENT_ID: 'ios-client',
      OBB_GOOGLE_ANDROID_CLIENT_ID: 'android-client',
    };
    const configService = {
      get: jest.fn((key) => config[key as keyof typeof config] || ''),
    } as unknown as ConfigService;
    const userService = {
      findByLoginId: jest.fn().mockResolvedValue({
        id: 'user-id',
        username: 'username',
      }),
    };
    const i18n = { t: jest.fn() };
    const service = new GoogleService(
      configService,
      {} as any,
      userService as never,
      null as any,
      null as any,
      i18n as never,
      null as any,
    );
    jest
      .mocked(fetchWithRetry)
      .mockResolvedValue(
        Response.json({ sub: 'sub', email: 'email', aud: 'other-client' }),
      );

    await expect(service.handleMobileCallback('id-token')).rejects.toThrow(
      AppException,
    );
  });

  it('rejects mobile callback when email is not verified (unverified email)', async () => {
    const config = {
      OBB_GOOGLE_IOS_CLIENT_ID: 'ios-client',
      OBB_GOOGLE_ANDROID_CLIENT_ID: 'android-client',
    };
    const configService = {
      get: jest.fn((key) => config[key as keyof typeof config] || ''),
    } as unknown as ConfigService;
    const userService = {
      findByLoginId: jest.fn().mockResolvedValue({
        id: 'user-id',
        username: 'username',
      }),
    };
    const i18n = { t: jest.fn() };
    const service = new GoogleService(
      configService,
      {} as any,
      userService as never,
      null as any,
      null as any,
      i18n as never,
      null as any,
    );
    jest.mocked(fetchWithRetry).mockResolvedValue(
      Response.json({
        sub: 'sub',
        email: 'email',
        aud: 'ios-client',
        email_verified: false,
      }),
    );

    await expect(service.handleMobileCallback('id-token')).rejects.toThrow(
      AppException,
    );
  });

  it('records the personal namespace on a new mobile sign-up', async () => {
    const config = {
      OBB_GOOGLE_IOS_CLIENT_ID: 'ios-client',
      OBB_GOOGLE_ANDROID_CLIENT_ID: 'android-client',
    };
    const configService = {
      get: jest.fn((key: string, fallback?: string) => config[key] ?? fallback),
    } as unknown as ConfigService;
    const jwtService = { sign: jest.fn().mockReturnValue('jwt-1') };
    const userService = {
      findByLoginId: jest.fn().mockResolvedValue(null),
      findByEmail: jest.fn().mockResolvedValue(null),
      createUserBinding: jest.fn().mockResolvedValue({
        id: 'user-1',
        username: 'alice',
        email: 'alice@example.com',
      }),
    };
    const namespaceService = {
      createUserNamespace: jest.fn().mockResolvedValue({ id: 'ns-1' }),
    };
    const manager = { transaction: jest.fn(), update: jest.fn() };
    manager.transaction.mockImplementation((callback) => callback(manager));
    const dataSource = { manager };
    const socialService = {
      getValidUsername: jest.fn().mockResolvedValue('alice'),
    };
    const service = new GoogleService(
      configService,
      jwtService as never,
      userService as never,
      namespaceService as never,
      dataSource as never,
      { t: jest.fn() } as never,
      socialService as never,
    );
    jest.mocked(fetchWithRetry).mockResolvedValue(
      Response.json({
        sub: 'google-sub',
        email: 'alice@example.com',
        email_verified: true,
        aud: 'ios-client',
      }),
    );

    await expect(
      service.handleMobileCallback('id-token'),
    ).resolves.toMatchObject({
      id: 'user-1',
      is_new_user: true,
      access_token: 'jwt-1',
    });
    expect(namespaceService.createUserNamespace).toHaveBeenCalledTimes(1);
    expect(manager.update).toHaveBeenCalledWith(expect.anything(), 'user-1', {
      registrationNamespaceId: 'ns-1',
    });
  });

  function webCallback() {
    const config = {
      OBB_GOOGLE_CLIENT_ID: 'web-client',
      OBB_GOOGLE_CLIENT_SECRET: 'web-secret',
      OBB_GOOGLE_REDIRECT_URI: 'https://omnibox.pro/callback',
      OBB_GOOGLE_IOS_CLIENT_ID: 'ios-client',
      OBB_GOOGLE_ANDROID_CLIENT_ID: 'android-client',
    };
    const configService = {
      get: jest.fn((key: string, fallback?: string) => config[key] ?? fallback),
    } as unknown as ConfigService;
    const jwtService = { sign: jest.fn().mockReturnValue('jwt-1') };
    const userService = {
      findByLoginId: jest.fn().mockResolvedValue(null),
      bindingExistUser: jest.fn(),
      findByEmail: jest.fn().mockResolvedValue(null),
      createUserBinding: jest.fn().mockResolvedValue({
        id: 'user-1',
        username: 'alice',
        email: 'alice@example.com',
      }),
    };
    const namespaceService = {
      createUserNamespace: jest.fn().mockResolvedValue({ id: 'ns-1' }),
    };
    const manager = { transaction: jest.fn(), update: jest.fn() };
    manager.transaction.mockImplementation((callback) => callback(manager));
    const { cache, socialService } = registrationFixture();
    const service = new GoogleService(
      configService,
      jwtService as never,
      userService as never,
      namespaceService as never,
      { manager } as never,
      { t: (key: string) => key } as never,
      socialService as never,
    );
    const callback = (userId = '', attemptId?: string) => {
      jest
        .mocked(fetchWithRetry)
        .mockResolvedValueOnce(
          Response.json({ id_token: 'id-token', access_token: 'access-token' }),
        )
        .mockResolvedValueOnce(
          Response.json({ sub: 'google-sub', email: 'alice@example.com' }),
        );
      return service.handleCallback(
        'code-1',
        'state-1',
        userId,
        'zh',
        attemptId,
      );
    };
    return { callback, manager, userService, socialService, cache };
  }

  it('marks only the first web sign-up as new and caches the same result', async () => {
    const { callback, manager, userService, socialService } = webCallback();
    const result = await callback();
    expect(result).toMatchObject({
      id: 'user-1',
      access_token: 'jwt-1',
      is_new_user: true,
      redirectUrl: 'https://omnibox.pro/callback',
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

  checkRegistrationRecovery('google', webCallback);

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
