import { ExecutionContext } from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import { of, throwError } from 'rxjs';

import { UserInterceptor } from './user.interceptor';

describe('UserInterceptor', () => {
  const setAttribute = jest.fn();
  const end = jest.fn();
  const spanContext = jest.fn(() => ({
    traceId: '11111111111111111111111111111111',
  }));
  const startActiveSpan = jest.fn((_name, _options, _context, callback) =>
    callback({ setAttribute, end, spanContext }),
  );

  beforeEach(() => {
    jest.spyOn(trace, 'getTracer').mockReturnValue({ startActiveSpan } as any);
    setAttribute.mockClear();
    end.mockClear();
    spanContext.mockClear();
    startActiveSpan.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['GET', '/api/v1/wechat/callback'],
    ['GET', '/api/v1/wechat/callback?code=abc'],
    ['POST', '/api/v1/google/callback'],
    ['POST', '/api/v1/auth/verify-otp'],
  ])('sets user.id for successful %s %s responses', (method, url) => {
    const interceptor = new UserInterceptor();
    const context = createHttpContext({ method, url });
    const next = { handle: () => of({ id: 'user-1' }) };

    interceptor.intercept(context, next).subscribe();

    expect(setAttribute).toHaveBeenCalledWith('user.id', 'user-1');
    expect(end).toHaveBeenCalled();
  });

  it('reports attribution activity on login routes', () => {
    const reportActivity = jest.fn();
    const interceptor = new UserInterceptor({
      reportActivity,
    } as any);
    const context = createHttpContext({
      method: 'POST',
      url: '/api/v1/login',
    });
    const next = { handle: () => of({ id: 'user-1' }) };

    interceptor.intercept(context, next).subscribe();

    expect(reportActivity).toHaveBeenCalledWith('user-1');
  });

  it('reports attribution activity from res.json login payloads', () => {
    const reportActivity = jest.fn();
    const interceptor = new UserInterceptor({
      reportActivity,
    } as any);
    const json = jest.fn((body: unknown) => body);
    const response = { json };
    const context = createHttpContext(
      {
        method: 'POST',
        url: '/api/v1/auth/verify-otp',
      },
      response,
    );
    const next = {
      handle: () => {
        response.json({ id: 'user-1', access_token: 'token' });
        return of(response);
      },
    };

    interceptor.intercept(context, next).subscribe();

    expect(reportActivity).toHaveBeenCalledWith('user-1');
  });

  it('does not report attribution activity on ordinary authenticated requests', () => {
    const reportActivity = jest.fn();
    const reportCoreOp = jest.fn();
    const interceptor = new UserInterceptor({
      reportActivity,
      reportCoreOp,
    } as any);
    const context = createHttpContext({
      method: 'GET',
      url: '/api/v1/users/me',
      user: { id: 'user-1' },
    });
    const next = { handle: () => of({ id: 'user-1' }) };

    interceptor.intercept(context, next).subscribe();

    expect(reportActivity).not.toHaveBeenCalled();
    expect(reportCoreOp).not.toHaveBeenCalled();
  });

  it('reports core op once on successful core-op HTTP request with span traceId', () => {
    const reportCoreOp = jest.fn();
    const interceptor = new UserInterceptor({ reportCoreOp } as any);
    const context = createHttpContext({
      method: 'POST',
      url: '/api/v1/namespaces/ns-1/resources',
      user: { id: 'user-1' },
    });
    const next = { handle: () => of({ id: 'res-1' }) };

    interceptor.intercept(context, next).subscribe();

    expect(reportCoreOp).toHaveBeenCalledTimes(1);
    expect(reportCoreOp).toHaveBeenCalledWith(
      'user-1',
      '11111111111111111111111111111111',
      expect.any(Date),
    );
  });

  it.each([
    [202, 1],
    [400, 0],
    [503, 0],
  ])(
    'reports message submissions with HTTP %i %i times',
    (statusCode, count) => {
      const reportCoreOp = jest.fn();
      const interceptor = new UserInterceptor({ reportCoreOp } as any);
      const context = createHttpContext(
        {
          method: 'POST',
          url: '/api/v1/namespaces/ns/wizard/conversations/c/messages?source=web',
          user: { id: 'user-1' },
        },
        { json: jest.fn(), statusCode },
      );
      interceptor.intercept(context, { handle: () => of({}) }).subscribe();
      expect(reportCoreOp).toHaveBeenCalledTimes(count);
    },
  );

  it('reports core op only once for multi-chunk SSE responses', () => {
    const reportCoreOp = jest.fn();
    const interceptor = new UserInterceptor({ reportCoreOp } as any);
    const context = createHttpContext({
      method: 'POST',
      url: '/api/v1/namespaces/ns-1/wizard/ask',
      user: { id: 'user-1' },
    });
    const next = { handle: () => of({ data: 'a' }, { data: 'b' }) };

    interceptor.intercept(context, next).subscribe();

    expect(reportCoreOp).toHaveBeenCalledTimes(1);
  });

  it('does not report core op when the request throws an error', () => {
    const reportCoreOp = jest.fn();
    const interceptor = new UserInterceptor({ reportCoreOp } as any);
    const context = createHttpContext({
      method: 'PATCH',
      url: '/api/v1/namespaces/ns-1/resources/res-1',
      user: { id: 'user-1' },
    });
    const next = { handle: () => throwError(() => new Error('boom')) };

    interceptor.intercept(context, next).subscribe({ error: () => undefined });

    expect(reportCoreOp).not.toHaveBeenCalled();
  });

  it('reads x-user-id header only for internal core-op routes', () => {
    const reportCoreOp = jest.fn();
    const interceptor = new UserInterceptor({ reportCoreOp } as any);
    const internalCtx = createHttpContext({
      method: 'POST',
      url: '/internal/api/v1/namespaces/ns-1/wizard/collect/url',
      headers: { 'x-user-id': 'user-internal' },
    });
    const publicCtx = createHttpContext({
      method: 'POST',
      url: '/api/v1/namespaces/ns-1/resources',
      headers: { 'x-user-id': 'spoofed-user' },
    });

    interceptor
      .intercept(internalCtx, { handle: () => of({ id: 'task-1' }) })
      .subscribe();
    interceptor
      .intercept(publicCtx, { handle: () => of({ id: 'res-1' }) })
      .subscribe();

    expect(reportCoreOp).toHaveBeenCalledTimes(1);
    expect(reportCoreOp).toHaveBeenCalledWith(
      'user-internal',
      '11111111111111111111111111111111',
      expect.any(Date),
    );
  });
});

function createHttpContext(
  request: {
    method: string;
    url: string;
    originalUrl?: string;
    user?: { id: string };
    headers?: Record<string, string | string[] | undefined>;
  },
  response: { json: jest.Mock; statusCode?: number } = { json: jest.fn() },
): ExecutionContext {
  return {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as ExecutionContext;
}
