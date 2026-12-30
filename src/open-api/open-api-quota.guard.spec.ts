import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  APIKeyPermissionTarget,
  APIKeyPermissionType,
} from 'omniboxd/api-key/api-key.entity';
import { IS_API_KEY_AUTH } from 'omniboxd/auth/api-key/api-key.auth.decorator';
import { NamespaceTier } from 'omniboxd/namespaces/dto/namespace-tier.enum';
import { SKIP_OPEN_API_QUOTA } from 'omniboxd/open-api/open-api-quota.decorator';
import {
  OpenAPIQuotaGuard,
  resolveRequiredOpenApiTier,
} from 'omniboxd/open-api/open-api-quota.guard';
import { OpenAPIQuotaService } from 'omniboxd/open-api/open-api-quota.service';

describe('OpenAPIQuotaGuard', () => {
  const createContext = (options: {
    url?: string;
    apiKey?: any;
    headers?: Record<string, string>;
  }) => {
    const response = { setHeader: jest.fn() };
    const request = {
      originalUrl: options.url ?? '/open/api/v1/resources',
      apiKey: options.apiKey,
      headers: options.headers ?? {},
    };
    const context = {
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => response,
      }),
      getHandler: () => 'handler',
      getClass: () => 'class',
    } as unknown as ExecutionContext;
    return { context, response };
  };

  it('computes required tier from permission metadata', () => {
    expect(resolveRequiredOpenApiTier(undefined)).toBe(NamespaceTier.FREE);
    expect(
      resolveRequiredOpenApiTier([
        {
          target: APIKeyPermissionTarget.RESOURCES,
          permissions: [APIKeyPermissionType.CREATE],
        },
      ]),
    ).toBe(NamespaceTier.FREE);
    expect(
      resolveRequiredOpenApiTier([
        {
          target: APIKeyPermissionTarget.TAGS,
          permissions: [APIKeyPermissionType.CREATE],
        },
      ]),
    ).toBe(NamespaceTier.FREE);
    expect(
      resolveRequiredOpenApiTier([
        {
          target: APIKeyPermissionTarget.SEARCH,
          permissions: [APIKeyPermissionType.READ],
        },
      ]),
    ).toBe(NamespaceTier.GO);
    expect(
      resolveRequiredOpenApiTier([
        {
          target: APIKeyPermissionTarget.CHAT,
          permissions: [APIKeyPermissionType.CREATE],
        },
      ]),
    ).toBe(NamespaceTier.GO);
    expect(
      resolveRequiredOpenApiTier([
        {
          target: APIKeyPermissionTarget.RESOURCES,
          permissions: [APIKeyPermissionType.UPDATE],
        },
      ]),
    ).toBe(NamespaceTier.PRO);
    expect(
      resolveRequiredOpenApiTier([
        {
          target: APIKeyPermissionTarget.RESOURCES,
          permissions: [APIKeyPermissionType.DELETE],
        },
      ]),
    ).toBe(NamespaceTier.PRO);
  });

  it('exempts official built-in bot API keys from tier, QPS, and 24h limits', async () => {
    const reflector = { getAllAndOverride: jest.fn() } as unknown as Reflector;
    const quotaMock = {
      isProConfigured: jest.fn().mockReturnValue(true),
      getNamespaceUsage: jest.fn(),
      assertQpsLimit: jest.fn(),
      assertAndConsume: jest.fn(),
    };
    const guard = new OpenAPIQuotaGuard(
      reflector,
      quotaMock as unknown as OpenAPIQuotaService,
    );
    const { context } = createContext({
      apiKey: { namespaceId: 'ns-1', attrs: { related_app_id: 'qq_bot' } },
    });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(quotaMock.getNamespaceUsage).not.toHaveBeenCalled();
    expect(quotaMock.assertQpsLimit).not.toHaveBeenCalled();
    expect(quotaMock.assertAndConsume).not.toHaveBeenCalled();
  });

  it('skips tier and QPS checks in standalone mode without pro', async () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(false),
    } as unknown as Reflector;
    const quotaMock = {
      isProConfigured: jest.fn().mockReturnValue(false),
      getNamespaceUsage: jest.fn(),
      assertQpsLimit: jest.fn(),
      assertAndConsume: jest.fn().mockResolvedValue(undefined),
    };
    const guard = new OpenAPIQuotaGuard(
      reflector,
      quotaMock as unknown as OpenAPIQuotaService,
    );
    const { context } = createContext({
      apiKey: { namespaceId: 'ns-1', attrs: {} },
    });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(quotaMock.getNamespaceUsage).not.toHaveBeenCalled();
    expect(quotaMock.assertQpsLimit).not.toHaveBeenCalled();
    expect(quotaMock.assertAndConsume).toHaveBeenCalledWith('ns-1');
  });

  it('rejects Free tier on Go-required endpoint even when @SkipOpenAPIQuota is set', async () => {
    const reflector = {
      getAllAndOverride: jest.fn((key: string) => {
        if (key === SKIP_OPEN_API_QUOTA) return true;
        if (key === IS_API_KEY_AUTH) {
          return {
            permissions: [
              {
                target: APIKeyPermissionTarget.CHAT,
                permissions: [APIKeyPermissionType.CREATE],
              },
            ],
          };
        }
        return undefined;
      }),
    } as unknown as Reflector;
    const quotaMock = {
      isProConfigured: jest.fn().mockReturnValue(true),
      getNamespaceUsage: jest.fn().mockResolvedValue({
        tier: NamespaceTier.FREE,
        openApiQpsLimit: 1,
        openApiRequestsPer24h: 10,
      }),
      assertQpsLimit: jest.fn(),
      assertAndConsume: jest.fn(),
    };
    const guard = new OpenAPIQuotaGuard(
      reflector,
      quotaMock as unknown as OpenAPIQuotaService,
    );
    const { context } = createContext({
      url: '/open/api/v1/wizard/ask',
      apiKey: { namespaceId: 'ns-1', attrs: {} },
    });

    await expect(guard.canActivate(context)).rejects.toMatchObject({
      code: 'OPEN_API_TIER_PERMISSION_DENIED',
      status: 403,
      data: { tier: NamespaceTier.FREE, required_tier: NamespaceTier.GO },
    });
    expect(quotaMock.assertQpsLimit).not.toHaveBeenCalled();
  });

  it('enforces QPS on @SkipOpenAPIQuota endpoints while skipping 24h count', async () => {
    const reflector = {
      getAllAndOverride: jest.fn((key: string) => {
        if (key === SKIP_OPEN_API_QUOTA) return true;
        if (key === IS_API_KEY_AUTH) {
          return {
            permissions: [
              {
                target: APIKeyPermissionTarget.RESOURCES,
                permissions: [APIKeyPermissionType.CREATE],
              },
            ],
          };
        }
        return undefined;
      }),
    } as unknown as Reflector;
    const usage = {
      tier: NamespaceTier.FREE,
      openApiQpsLimit: 1,
      openApiRequestsPer24h: 10,
    };
    const quotaMock = {
      isProConfigured: jest.fn().mockReturnValue(true),
      getNamespaceUsage: jest.fn().mockResolvedValue(usage),
      assertQpsLimit: jest.fn().mockResolvedValue(undefined),
      assertAndConsume: jest.fn(),
    };
    const guard = new OpenAPIQuotaGuard(
      reflector,
      quotaMock as unknown as OpenAPIQuotaService,
    );
    const { context, response } = createContext({
      apiKey: { namespaceId: 'ns-1', attrs: {} },
    });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(quotaMock.assertQpsLimit).toHaveBeenCalledWith('ns-1', 1, response);
    expect(quotaMock.assertAndConsume).not.toHaveBeenCalled();
  });

  it('enforces tier, QPS, and 24h count with a single usage lookup for counted endpoints', async () => {
    const reflector = {
      getAllAndOverride: jest.fn((key: string) => {
        if (key === SKIP_OPEN_API_QUOTA) return false;
        if (key === IS_API_KEY_AUTH) {
          return {
            permissions: [
              {
                target: APIKeyPermissionTarget.RESOURCES,
                permissions: [APIKeyPermissionType.UPDATE],
              },
            ],
          };
        }
        return undefined;
      }),
    } as unknown as Reflector;
    const usage = {
      tier: NamespaceTier.PRO,
      openApiQpsLimit: 3,
      openApiRequestsPer24h: 1000,
    };
    const quotaMock = {
      isProConfigured: jest.fn().mockReturnValue(true),
      getNamespaceUsage: jest.fn().mockResolvedValue(usage),
      assertQpsLimit: jest.fn().mockResolvedValue(undefined),
      assertAndConsume: jest.fn().mockResolvedValue(undefined),
    };
    const guard = new OpenAPIQuotaGuard(
      reflector,
      quotaMock as unknown as OpenAPIQuotaService,
    );
    const { context, response } = createContext({
      apiKey: { namespaceId: 'ns-1', attrs: {} },
    });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(quotaMock.getNamespaceUsage).toHaveBeenCalledTimes(1);
    expect(quotaMock.assertQpsLimit).toHaveBeenCalledWith('ns-1', 3, response);
    expect(quotaMock.assertAndConsume).toHaveBeenCalledWith(
      'ns-1',
      usage,
      response,
    );
  });
});
