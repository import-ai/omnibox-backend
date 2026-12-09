import { randomUUID } from 'node:crypto';

import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  Optional,
} from '@nestjs/common';
import { context, INVALID_TRACEID, trace } from '@opentelemetry/api';
import { AttributionReporter } from 'omniboxd/attribution/attribution-reporter.service';
import {
  isCoreOpHttpRequest,
  isCoreOpWsPattern,
} from 'omniboxd/attribution/core-op-request';
import { Observable } from 'rxjs';
import { finalize, tap } from 'rxjs/operators';
import { Socket } from 'socket.io';

const LOGIN_ROUTES = [
  { method: 'GET', url: '/api/v1/wechat/callback' },
  { method: 'POST', url: '/api/v1/wechat/login/native' },
  { method: 'POST', url: '/api/v1/wechat/login/mini_program' },
  { method: 'POST', url: '/api/v1/auth/accept-invite' },
  { method: 'POST', url: '/api/v1/auth/verify-otp' },
  { method: 'POST', url: '/api/v1/auth/verify-magic' },
  { method: 'POST', url: '/api/v1/auth/verify-phone-otp' },
  { method: 'POST', url: '/api/v1/google/callback' },
  { method: 'POST', url: '/api/v1/google/mobile' },
  { method: 'POST', url: '/api/v1/apple/callback' },
  { method: 'POST', url: '/api/v1/apple/mobile' },
  { method: 'POST', url: '/api/v1/login' },
];

function isLoginRoute(method: string, url: string): boolean {
  const path = url.split('?')[0];
  return LOGIN_ROUTES.some(
    (route) => route.method === method && route.url === path,
  );
}

function readInternalHeaderUserId(
  url: string,
  headers: Record<string, string | string[] | undefined> | undefined,
): string | null {
  if (!url.split('?')[0].startsWith('/internal/api/v1/') || !headers) {
    return null;
  }
  const raw = headers['x-user-id'];
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  if (Array.isArray(raw) && typeof raw[0] === 'string' && raw[0].trim()) {
    return raw[0].trim();
  }
  return null;
}

@Injectable()
export class UserInterceptor implements NestInterceptor {
  constructor(
    @Optional() private readonly attributionReporter?: AttributionReporter,
  ) {}

  intercept(
    executionContext: ExecutionContext,
    next: CallHandler,
  ): Observable<any> {
    const tracer = trace.getTracer('user-interceptor');
    return tracer.startActiveSpan(
      'UserInterceptor',
      {},
      context.active(),
      (span) => {
        const ctxType = executionContext.getType();
        let userId: string | null = null;
        let isCoreOp = false;
        let coreOpReported = false;
        if (ctxType === 'http') {
          const httpReq = executionContext.switchToHttp().getRequest();
          const httpRes = executionContext.switchToHttp().getResponse();
          const requestUrl = httpReq.originalUrl ?? httpReq.url;
          if (httpReq.user?.id) {
            userId = httpReq.user.id;
          } else {
            userId = readInternalHeaderUserId(requestUrl, httpReq.headers);
          }
          isCoreOp = isCoreOpHttpRequest(httpReq.method, requestUrl);
          if (
            isLoginRoute(httpReq.method, httpReq.url) &&
            httpRes &&
            typeof httpRes.json === 'function'
          ) {
            const originalJson = httpRes.json.bind(httpRes);
            httpRes.json = (body: unknown) => {
              if (
                !userId &&
                body &&
                typeof body === 'object' &&
                'id' in body &&
                typeof (body as { id: unknown }).id === 'string'
              ) {
                userId = (body as { id: string }).id;
              }
              return originalJson(body);
            };
          }
        } else if (ctxType === 'ws') {
          const wsContext = executionContext.switchToWs();
          const client = wsContext.getClient<Socket>();
          userId = client.data?.userId ?? null;
          isCoreOp = isCoreOpWsPattern(wsContext.getPattern());
        }
        const reportCoreOpOnce = () => {
          if (!isCoreOp || coreOpReported || !userId) {
            return;
          }
          coreOpReported = true;
          const rawTraceId = span.spanContext?.().traceId;
          const traceId =
            rawTraceId && rawTraceId !== INVALID_TRACEID
              ? rawTraceId
              : randomUUID();
          this.attributionReporter?.reportCoreOp(userId, traceId, new Date());
        };
        return next.handle().pipe(
          tap({
            next: (responseBody) => {
              if (!userId && ctxType === 'http') {
                const httpReq = executionContext.switchToHttp().getRequest();
                if (
                  isLoginRoute(httpReq.method, httpReq.url) &&
                  responseBody?.id
                ) {
                  userId = responseBody.id;
                }
              }
              reportCoreOpOnce();
            },
            complete: () => {
              reportCoreOpOnce();
            },
          }),
          finalize(() => {
            if (userId) {
              span.setAttribute('user.id', userId);
              if (ctxType === 'http') {
                const httpReq = executionContext.switchToHttp().getRequest();
                if (isLoginRoute(httpReq.method, httpReq.url)) {
                  this.attributionReporter?.reportActivity(userId);
                }
              }
            }
            span.end();
          }),
        );
      },
    );
  }
}
