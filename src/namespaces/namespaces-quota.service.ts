import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { trace } from '@opentelemetry/api';
import { plainToInstance } from 'class-transformer';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import type { PreCheckResult } from 'omniboxd/namespace-resources/dto/retry-resource.dto';
import { getActiveTraceHeaders } from 'omniboxd/tracing/trace-headers';

import {
  NamespaceTier,
  normalizeNamespaceTier,
} from './dto/namespace-tier.enum';
import { NamespaceUsageDto } from './dto/namespace-usage.dto';

export const LOCAL_NAMESPACE_USAGE_PROVIDER = Symbol(
  'LOCAL_NAMESPACE_USAGE_PROVIDER',
);

export interface LocalNamespaceUsageProvider {
  getNamespaceUsage(namespaceId: string): Promise<NamespaceUsageDto>;
}

interface ProNamespaceInfo {
  namespace_id: string;
  tier: NamespaceTier;
  max_parallelism: number;
}

@Injectable()
export class NamespacesQuotaService {
  private readonly proUrl: string | undefined;

  constructor(
    private readonly configService: ConfigService,
    @Optional()
    @Inject(LOCAL_NAMESPACE_USAGE_PROVIDER)
    private readonly localUsageProvider?: LocalNamespaceUsageProvider,
  ) {
    this.proUrl = this.configService.get<string>('OBB_PRO_URL');
  }

  isProConfigured(): boolean {
    return Boolean(this.localUsageProvider || this.proUrl);
  }

  async preCheckUsage(
    namespaceId: string,
    body: Record<string, unknown>,
  ): Promise<PreCheckResult> {
    const fallback = { allowed: true, code: null };
    if (!this.proUrl) return fallback;
    try {
      const response = await fetch(
        this.proUrl +
          '/internal/api/v1/namespaces/' +
          encodeURIComponent(namespaceId) +
          '/usages/pre-check',
        {
          method: 'POST',
          headers: {
            ...getActiveTraceHeaders(),
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(5000),
        },
      );
      if (response.status === 403)
        throw new AppException('Not authorized', 'NOT_AUTHORIZED', 403);
      if (!response.ok) throw new Error('Pre-check unavailable');
      const result = await response.json();
      if (typeof result?.allowed !== 'boolean')
        throw new Error('Invalid pre-check result');
      return result;
    } catch (err) {
      if (err instanceof AppException) throw err;
      trace.getActiveSpan()?.addEvent('retry.precheck_unavailable');
      return fallback;
    }
  }
  async getNamespaceUsage(namespaceId: string): Promise<NamespaceUsageDto> {
    if (this.localUsageProvider) {
      return await this.localUsageProvider.getNamespaceUsage(namespaceId);
    }
    if (!this.proUrl) {
      return new NamespaceUsageDto();
    }
    let response: Response;
    try {
      response = await fetch(
        `${this.proUrl}/internal/api/v1/namespaces/${namespaceId}/usages`,
        { headers: getActiveTraceHeaders() },
      );
    } catch {
      return new NamespaceUsageDto();
    }
    if (!response.ok) {
      throw new AppException(
        `Failed to get usage for namespace ${namespaceId}`,
        'INTERNAL_SERVER_ERROR',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
    const data = await response.json();
    // Fields absent from an older backend-pro's response fall back to the
    // NamespaceUsageDto property defaults.
    return plainToInstance(NamespaceUsageDto, data, {
      exposeDefaultValues: true,
    });
  }

  async batchGetNamespaceParallelism(
    namespaceIds: string[],
  ): Promise<Record<string, number>> {
    const namespaces = await this.batchGetNamespaceInfos(namespaceIds);
    const parallelismById = new Map(
      namespaces.map((namespace) => [
        namespace.namespace_id,
        namespace.max_parallelism,
      ]),
    );
    const defaultTaskParallelism = new NamespaceUsageDto().taskParallelism;
    return Object.fromEntries(
      namespaceIds.map((id) => [
        id,
        parallelismById.get(id) ?? defaultTaskParallelism,
      ]),
    );
  }

  async getNamespaceTier(namespaceId: string): Promise<NamespaceTier> {
    if (this.localUsageProvider) {
      const usage =
        await this.localUsageProvider.getNamespaceUsage(namespaceId);
      return normalizeNamespaceTier(usage.tier);
    }
    if (!this.proUrl) {
      return NamespaceTier.FREE;
    }
    const namespaces = await this.batchGetNamespaceInfos([namespaceId]);
    return normalizeNamespaceTier(namespaces[0]?.tier);
  }

  private async batchGetNamespaceInfos(
    namespaceIds: string[],
  ): Promise<ProNamespaceInfo[]> {
    if (!this.proUrl || namespaceIds.length === 0) {
      return [];
    }
    const params = new URLSearchParams({
      namespace_ids: namespaceIds.join(','),
    });
    try {
      const response = await fetch(
        `${this.proUrl}/internal/api/v1/pro-namespaces?${params}`,
        { headers: getActiveTraceHeaders() },
      );
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as {
          message?: string;
          code?: string;
        };
        throw new AppException(
          data.message ?? `Pro API error: ${response.statusText}`,
          data.code ?? 'PRO_NAMESPACE_INFO_FAILED',
          response.status as HttpStatus,
        );
      }
      const data = (await response.json()) as {
        namespaces: ProNamespaceInfo[];
      };
      return data.namespaces.map((item) => ({
        ...item,
        tier: normalizeNamespaceTier(item.tier),
      }));
    } catch (error) {
      if (error instanceof Error) {
        trace.getActiveSpan()?.recordException(error);
      }
      throw error;
    }
  }

  async isNamespaceReadonly(namespaceId: string): Promise<boolean> {
    const usage = await this.getNamespaceUsage(namespaceId);
    return usage.readonly;
  }
}
