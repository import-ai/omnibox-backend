import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  APIKeyPermission,
  APIKeyPermissionTarget,
  APIKeyPermissionType,
} from 'omniboxd/api-key/api-key.entity';
import {
  APIKeyAuthOptions,
  IS_API_KEY_AUTH,
} from 'omniboxd/auth/api-key/api-key.auth.decorator';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import {
  NamespaceTier,
  normalizeNamespaceTier,
  tierRank,
} from 'omniboxd/namespaces/dto/namespace-tier.enum';
import { SKIP_OPEN_API_QUOTA } from 'omniboxd/open-api/open-api-quota.decorator';
import { OpenAPIQuotaService } from 'omniboxd/open-api/open-api-quota.service';

export function resolveRequiredOpenApiTier(
  permissions?: APIKeyPermission[],
): NamespaceTier {
  if (!permissions || permissions.length === 0) {
    return NamespaceTier.FREE;
  }
  let required = NamespaceTier.FREE;
  for (const entry of permissions) {
    for (const perm of entry.permissions) {
      if (
        entry.target === APIKeyPermissionTarget.RESOURCES &&
        (perm === APIKeyPermissionType.UPDATE ||
          perm === APIKeyPermissionType.DELETE)
      ) {
        return NamespaceTier.PRO;
      }
      if (
        (entry.target === APIKeyPermissionTarget.RESOURCES &&
          perm === APIKeyPermissionType.READ) ||
        (entry.target === APIKeyPermissionTarget.SEARCH &&
          perm === APIKeyPermissionType.READ) ||
        (entry.target === APIKeyPermissionTarget.TAGS &&
          perm === APIKeyPermissionType.READ) ||
        (entry.target === APIKeyPermissionTarget.CHAT &&
          perm === APIKeyPermissionType.CREATE)
      ) {
        required = NamespaceTier.GO;
      }
    }
  }
  return required;
}

@Injectable()
export class OpenAPIQuotaGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly quotaService: OpenAPIQuotaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest();
    const response = http.getResponse();
    const url = request.originalUrl || request.url || '';
    if (!url.startsWith('/open/api/v1')) {
      return true;
    }

    const apiKey = request.apiKey;
    if (!apiKey?.namespaceId) {
      return true;
    }

    // Official built-in bots are exempt from external Open API tier/QPS/24h limits.
    if (apiKey.attrs?.related_app_id) {
      return true;
    }

    const shouldSkip = this.reflector.getAllAndOverride<boolean>(
      SKIP_OPEN_API_QUOTA,
      [context.getHandler(), context.getClass()],
    );

    if (
      typeof this.quotaService.isProConfigured !== 'function' ||
      !this.quotaService.isProConfigured()
    ) {
      if (!shouldSkip) {
        await this.quotaService.assertAndConsume(apiKey.namespaceId);
      }
      return true;
    }

    const usage = await this.quotaService.getNamespaceUsage(apiKey.namespaceId);

    const authOptions = this.reflector.getAllAndOverride<APIKeyAuthOptions>(
      IS_API_KEY_AUTH,
      [context.getHandler(), context.getClass()],
    );
    const requiredTier = resolveRequiredOpenApiTier(authOptions?.permissions);
    const currentTier = normalizeNamespaceTier(usage.tier);
    if (tierRank(currentTier) < tierRank(requiredTier)) {
      throw new AppException(
        'Current plan does not support this Open API operation',
        'OPEN_API_TIER_PERMISSION_DENIED',
        HttpStatus.FORBIDDEN,
        {
          tier: currentTier,
          required_tier: requiredTier,
        },
      );
    }

    await this.quotaService.assertQpsLimit(
      apiKey.namespaceId,
      usage.openApiQpsLimit,
      response,
    );

    if (shouldSkip) {
      return true;
    }

    await this.quotaService.assertAndConsume(
      apiKey.namespaceId,
      usage,
      response,
    );
    return true;
  }
}
