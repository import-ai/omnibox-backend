import { DataSource } from 'typeorm';

import { AuthService } from './auth.service';

describe('AuthService.signUpConfirm', () => {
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
      findByEmail: jest.fn(() => Promise.resolve(null)),
      create: jest.fn(() => Promise.resolve(user)),
    };
    const namespaceService = {
      createUserNamespace: jest.fn(() => Promise.resolve(namespace)),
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
      {} as never,
      {} as never,
      {} as never,
    );
    return { service, namespaceService, manager, userService };
  }

  it('returns the personal namespace created by the sign-up', async () => {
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
});
