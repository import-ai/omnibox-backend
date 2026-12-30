import { HttpStatus, Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { NamespaceUsageDto } from 'omniboxd/namespaces/dto/namespace-usage.dto';
import { NamespacesQuotaService } from 'omniboxd/namespaces/namespaces-quota.service';
import { OpenAPIRequestsQuotaDto } from 'omniboxd/open-api/open-api-quota.dto';
import { createClient, RedisClientType } from 'redis';

const ROLLING_WINDOW_MS = 24 * 60 * 60 * 1000;
const QPS_WINDOW_MS = 1000;

interface HeaderSetter {
  setHeader(name: string, value: string): unknown;
}

const CONSUME_QUOTA_SCRIPT = `
local current = redis.call('GET', KEYS[1])
local limit = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])

if current and tonumber(current) >= limit then
  return {0, tonumber(current), redis.call('PTTL', KEYS[1])}
end

local next = redis.call('INCR', KEYS[1])
if next == 1 then
  redis.call('PEXPIRE', KEYS[1], ttl)
end

return {1, next, redis.call('PTTL', KEYS[1])}
`;

@Injectable()
export class OpenAPIQuotaService implements OnModuleDestroy {
  private redisClient: RedisClientType | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly namespacesQuotaService: NamespacesQuotaService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    if (this.redisClient?.isOpen) {
      await this.redisClient.quit();
    }
  }

  isProConfigured(): boolean {
    return this.namespacesQuotaService.isProConfigured();
  }

  async getNamespaceUsage(namespaceId: string): Promise<NamespaceUsageDto> {
    return await this.namespacesQuotaService.getNamespaceUsage(namespaceId);
  }

  async assertQpsLimit(
    namespaceId: string,
    limit: number,
    response?: HeaderSetter,
  ): Promise<void> {
    const normalizedLimit = Math.floor(limit ?? 0);
    if (normalizedLimit <= 0) {
      return;
    }

    const client = await this.getRedisClient();
    const key = `open-api-qps:${namespaceId}`;
    const result = (await client.eval(CONSUME_QUOTA_SCRIPT, {
      keys: [key],
      arguments: [normalizedLimit.toString(), QPS_WINDOW_MS.toString()],
    })) as [number, number, number];

    const [allowed] = result;
    if (allowed === 1) {
      return;
    }

    response?.setHeader('Retry-After', '1');
    throw new AppException(
      'Open API QPS limit exceeded',
      'OPEN_API_QPS_LIMIT_EXCEEDED',
      HttpStatus.TOO_MANY_REQUESTS,
      { limit_per_second: normalizedLimit },
    );
  }

  async assertAndConsume(
    namespaceId: string,
    namespaceUsage?: NamespaceUsageDto,
    response?: HeaderSetter,
  ): Promise<void> {
    const usage =
      namespaceUsage ??
      (await this.namespacesQuotaService.getNamespaceUsage(namespaceId));
    const limit = this.getRequestsPer24hLimit(usage);
    if (limit <= 0) {
      return;
    }

    const client = await this.getRedisClient();
    const key = `open-api-requests-per-24h:${namespaceId}`;
    const result = (await client.eval(CONSUME_QUOTA_SCRIPT, {
      keys: [key],
      arguments: [limit.toString(), ROLLING_WINDOW_MS.toString()],
    })) as [number, number, number];

    const [allowed, used, pttlMs] = result;
    if (allowed === 1) {
      return;
    }

    const safeTtlMs = Math.max(0, Number(pttlMs) || 0);
    const retryAfterSeconds = Math.max(1, Math.ceil(safeTtlMs / 1000));
    const resetAt = new Date(Date.now() + safeTtlMs).toISOString();
    response?.setHeader('Retry-After', String(retryAfterSeconds));

    throw new AppException(
      'Open API requests per 24 hours exceeded',
      'OPEN_API_REQUESTS_PER_24H_EXCEEDED',
      HttpStatus.TOO_MANY_REQUESTS,
      {
        limit,
        used,
        reset_at: resetAt,
        retry_after_seconds: retryAfterSeconds,
      },
    );
  }

  async getQuotaStatus(
    namespaceId: string,
    namespaceUsage?: NamespaceUsageDto,
  ): Promise<OpenAPIRequestsQuotaDto> {
    const usage =
      namespaceUsage ??
      (await this.namespacesQuotaService.getNamespaceUsage(namespaceId));
    const limit = this.getRequestsPer24hLimit(usage);
    if (limit <= 0) {
      return {
        limit: 0,
        used: 0,
        remaining: null,
        resetAt: null,
      };
    }

    const client = await this.getRedisClient();
    const key = `open-api-requests-per-24h:${namespaceId}`;
    const [rawUsed, ttl] = await Promise.all([
      client.get(key),
      client.pTTL(key),
    ]);
    const used = Math.max(0, Number(rawUsed ?? 0) || 0);
    const remaining = Math.max(0, limit - used);
    const resetAt = ttl > 0 ? new Date(Date.now() + ttl) : null;

    return {
      limit,
      used,
      remaining,
      resetAt,
    };
  }

  private getRequestsPer24hLimit(usage: NamespaceUsageDto): number {
    return Math.floor(usage.openApiRequestsPer24h ?? 0);
  }

  private async getRedisClient(): Promise<RedisClientType> {
    if (this.redisClient?.isOpen) {
      return this.redisClient;
    }

    const redisUrl = this.configService.get<string>('OBB_REDIS_URL');
    if (!redisUrl) {
      throw new Error(
        'OBB_REDIS_URL is required when Open API requests per 24h quota is enabled',
      );
    }

    this.redisClient = createClient({ url: redisUrl });
    await this.redisClient.connect();
    return this.redisClient;
  }
}
