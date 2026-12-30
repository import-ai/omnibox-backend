import type { WebSocialLoginResponseDto } from 'omniboxd/auth/dto/web-social-login-response.dto';
import { SocialService } from 'omniboxd/auth/social.service';

export function registrationFixture() {
  const registrations = new Map<string, string>();
  const cache = {
    set: jest.fn((_ns: string, key: string, value: string) => {
      registrations.set(key, value);
      return Promise.resolve();
    }),
    get: jest.fn((_ns: string, key: string) =>
      Promise.resolve(registrations.get(key)),
    ),
  };
  const socialService = Object.assign(
    new SocialService({} as never, {} as never, cache as never, {} as never),
    {
      getState: jest.fn().mockResolvedValue({
        nonce: 'nonce-1',
        redirectUrl: 'https://omnibox.pro/callback',
      }),
      updateState: jest.fn().mockResolvedValue(undefined),
      getValidUsername: jest.fn().mockResolvedValue('alice'),
      formatName: jest.fn().mockReturnValue('alice'),
    },
  );
  return { cache, socialService };
}

export const attempt = '5ff2d5b5-8563-4383-8e8e-e38673cf0e70';
const retry = 'e4761dc3-6e92-41f8-895e-cbca707762d1';

export function checkRegistrationRecovery(
  provider: 'google' | 'apple',
  webCallback: () => {
    callback: (
      userId?: string,
      attemptId?: string,
    ) => Promise<WebSocialLoginResponseDto>;
    userService: { findByLoginId: jest.Mock; createUserBinding: jest.Mock };
    cache: ReturnType<typeof registrationFixture>['cache'];
  },
) {
  it('recovers only the original registration after a lost web response', async () => {
    const { callback, userService, cache } = webCallback();
    await callback('', attempt);
    expect(cache.set).toHaveBeenCalledWith(
      expect.any(String),
      provider + ':user-1',
      attempt,
      900000,
    );
    userService.findByLoginId.mockResolvedValue({
      id: 'user-1',
      username: 'alice',
    });
    for (let i = 0; i < 2; i++) {
      await expect(callback('', retry)).resolves.toMatchObject({
        id: 'user-1',
        is_new_user: false,
        registration_recovery_id: attempt,
      });
    }
    await expect(callback('user-1', retry)).resolves.not.toHaveProperty(
      'registration_recovery_id',
    );
    await expect(callback()).resolves.not.toHaveProperty(
      'registration_recovery_id',
    );
    userService.findByLoginId.mockResolvedValue({
      id: 'other',
      username: 'other',
    });
    await expect(callback('', retry)).resolves.not.toHaveProperty(
      'registration_recovery_id',
    );
    expect(userService.createUserBinding).toHaveBeenCalledTimes(1);
    expect(cache.set).toHaveBeenCalledTimes(1);
  });

  it('does not require a recovery cache or accept malformed attempts', async () => {
    const { callback, userService, cache } = webCallback();
    await expect(callback('', 'not-a-uuid')).resolves.toMatchObject({
      is_new_user: true,
    });
    expect(cache.set).not.toHaveBeenCalled();
    cache.set.mockRejectedValueOnce(new Error('unavailable'));
    await expect(callback('', attempt)).resolves.toMatchObject({
      is_new_user: true,
    });
    userService.findByLoginId.mockResolvedValue({
      id: 'user-1',
      username: 'alice',
    });
    cache.get.mockRejectedValueOnce(new Error('unavailable'));
    await expect(callback('', retry)).resolves.toMatchObject({
      is_new_user: false,
    });
  });
}
