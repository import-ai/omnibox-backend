import { ExecutionContext, UnauthorizedException } from '@nestjs/common';

import { InternalTokenGuard } from './internal-token.guard';

const context = (
  headers: Record<string, string | string[] | undefined>,
): ExecutionContext =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ headers }) }),
  }) as ExecutionContext;

describe('InternalTokenGuard', () => {
  const originalToken = process.env.OBBOT_INTERNAL_TOKEN;

  afterEach(() => {
    if (originalToken === undefined) {
      delete process.env.OBBOT_INTERNAL_TOKEN;
    } else {
      process.env.OBBOT_INTERNAL_TOKEN = originalToken;
    }
  });

  it('accepts a matching token', () => {
    process.env.OBBOT_INTERNAL_TOKEN = 'service-token';
    const guard = new InternalTokenGuard();

    expect(
      guard.canActivate(context({ 'x-internal-token': 'service-token' })),
    ).toBe(true);
  });

  it('rejects a wrong token', () => {
    process.env.OBBOT_INTERNAL_TOKEN = 'service-token';
    const guard = new InternalTokenGuard();

    expect(() =>
      guard.canActivate(context({ 'x-internal-token': 'other-token' })),
    ).toThrow(UnauthorizedException);
  });

  it('rejects when the environment token is unset', () => {
    delete process.env.OBBOT_INTERNAL_TOKEN;
    const guard = new InternalTokenGuard();

    expect(() =>
      guard.canActivate(context({ 'x-internal-token': 'service-token' })),
    ).toThrow(UnauthorizedException);
  });

  it('rejects a missing header', () => {
    process.env.OBBOT_INTERNAL_TOKEN = 'service-token';
    const guard = new InternalTokenGuard();

    expect(() => guard.canActivate(context({}))).toThrow(UnauthorizedException);
  });

  it('uses the first value of a repeated header', () => {
    process.env.OBBOT_INTERNAL_TOKEN = 'service-token';
    const guard = new InternalTokenGuard();

    expect(
      guard.canActivate(
        context({ 'x-internal-token': ['service-token', 'other-token'] }),
      ),
    ).toBe(true);
  });
});
