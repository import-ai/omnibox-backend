import { DataSource } from 'typeorm';

import { AuthService } from './auth.service';

function build() {
  const user = {
    id: 'user-1',
    username: 'alice',
    email: 'alice@example.com',
  };
  const namespace = { id: 'ns-1', name: 'alice 的空间' };
  const manager: { transaction: jest.Mock } = { transaction: jest.fn() };
  manager.transaction.mockImplementation(
    (callback: (m: unknown) => Promise<unknown>) => callback(manager),
  );
  const jwtService = {
    verify: jest.fn(() => ({ email: 'alice@example.com' })),
    sign: jest.fn(() => 'jwt-1'),
  };
  const userService = {
    findByEmail: jest.fn((): Promise<unknown> => Promise.resolve(null)),
    findByPhone: jest.fn((): Promise<unknown> => Promise.resolve(null)),
    create: jest.fn(() => Promise.resolve(user)),
    createUserWithPhone: jest.fn(() => Promise.resolve(user)),
  };
  const namespaceService = {
    createUserNamespace: jest.fn(() => Promise.resolve(namespace)),
  };
  const otpService = {
    verifyOtp: jest.fn(() => Promise.resolve()),
    verifyMagicToken: jest.fn(() => Promise.resolve('alice@example.com')),
  };
  const socialService = {
    getValidUsername: jest.fn(() => Promise.resolve('alice')),
  };
  const service = new AuthService(
    jwtService as never,
    userService as never,
    {} as never,
    {} as never,
    namespaceService as never,
    {} as never,
    {} as never,
    { manager } as unknown as DataSource,
    { t: (key: string) => key } as never,
    otpService as never,
    socialService as never,
    {} as never,
  );
  return {
    service,
    namespaceService,
    userService,
    otpService,
    socialService,
  };
}

describe('AuthService sign-up namespace', () => {
  it('signUpConfirm returns the personal namespace created by the sign-up', async () => {
    const { service, namespaceService } = build();

    await expect(
      service.signUpConfirm('sign-up-token', {
        username: 'alice',
        password: 'password-1',
        lang: 'zh',
      }),
    ).resolves.toEqual({
      id: 'user-1',
      access_token: 'jwt-1',
      namespace_id: 'ns-1',
    });
    expect(namespaceService.createUserNamespace).toHaveBeenCalledWith(
      'user-1',
      'alice',
      expect.objectContaining({
        entityManager: expect.anything(),
        afterCommitHooks: [],
      }),
      'zh',
    );
  });

  it('verifyOTP returns the personal namespace for a new email user', async () => {
    const { service, namespaceService } = build();

    await expect(
      service.verifyOTP('alice@example.com', '123456', 'zh'),
    ).resolves.toEqual({
      id: 'user-1',
      is_new_user: true,
      access_token: 'jwt-1',
      namespace_id: 'ns-1',
    });
    expect(namespaceService.createUserNamespace).toHaveBeenCalledWith(
      'user-1',
      'alice',
      expect.objectContaining({ afterCommitHooks: [] }),
      'zh',
    );
  });

  it('verifyMagicLink returns the personal namespace for a new email user', async () => {
    const { service, namespaceService } = build();

    await expect(service.verifyMagicLink('magic-token', 'zh')).resolves.toEqual(
      {
        id: 'user-1',
        is_new_user: true,
        access_token: 'jwt-1',
        namespace_id: 'ns-1',
      },
    );
    expect(namespaceService.createUserNamespace).toHaveBeenCalledTimes(1);
  });

  it('verifyPhoneOTP returns the personal namespace for a new phone user', async () => {
    const { service, namespaceService, socialService } = build();

    await expect(
      service.verifyPhoneOTP('+8613800000000', '123456', 'zh'),
    ).resolves.toEqual({
      id: 'user-1',
      is_new_user: true,
      access_token: 'jwt-1',
      namespace_id: 'ns-1',
    });
    expect(socialService.getValidUsername).toHaveBeenCalled();
    expect(namespaceService.createUserNamespace).toHaveBeenCalledTimes(1);
  });

  it('does not return a namespace for an existing email user', async () => {
    const { service, namespaceService, userService } = build();
    userService.findByEmail.mockResolvedValue({
      id: 'user-old',
      username: 'old',
    });

    const result = await service.verifyOTP('alice@example.com', '123456');

    expect(result).toMatchObject({ id: 'user-old', is_new_user: false });
    expect((result as { namespace_id?: string }).namespace_id).toBeUndefined();
    expect(namespaceService.createUserNamespace).not.toHaveBeenCalled();
  });

  it('does not return a namespace for the phone race retry', async () => {
    const { service, namespaceService, userService } = build();
    userService.createUserWithPhone.mockRejectedValue({ code: '23505' });
    userService.findByPhone.mockResolvedValue({
      id: 'user-old',
      username: 'old',
    });

    const result = await service.verifyPhoneOTP('+8613800000000', '123456');

    expect(result).toMatchObject({ id: 'user-old', is_new_user: false });
    expect((result as { namespace_id?: string }).namespace_id).toBeUndefined();
    expect(namespaceService.createUserNamespace).not.toHaveBeenCalled();
  });
});
