import { HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Span, trace } from '@opentelemetry/api';

import { NamespaceTier } from './dto/namespace-tier.enum';
import { NamespaceSubscriptionValidityDto } from './dto/namespace-usage.dto';
import { NamespacesQuotaService } from './namespaces-quota.service';

describe('NamespacesQuotaService', () => {
  const createService = (proUrl = 'https://pro.example.com') =>
    new NamespacesQuotaService({
      get: jest.fn().mockReturnValue(proUrl),
    } as unknown as ConfigService);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('uses the current 10 MB Basic upload limit without a Pro backend', async () => {
    const service = new NamespacesQuotaService({
      get: jest.fn().mockReturnValue(undefined),
    } as unknown as ConfigService);
    await expect(
      service.getNamespaceUsage('namespace-id'),
    ).resolves.toMatchObject({
      fileUploadSizeLimit: 10 * 1024 * 1024,
    });
  });

  it('reads the effective upload limit from the Pro wire response', async () => {
    const service = createService();
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({ file_upload_size_limit: 128 * 1024 * 1024 }),
    } as Response);
    await expect(
      service.getNamespaceUsage('namespace-id'),
    ).resolves.toMatchObject({
      fileUploadSizeLimit: 128 * 1024 * 1024,
    });
  });

  it('uses the current Basic default for older Pro responses without an upload limit', async () => {
    const service = createService();
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
    } as Response);
    await expect(
      service.getNamespaceUsage('namespace-id'),
    ).resolves.toMatchObject({
      fileUploadSizeLimit: 10 * 1024 * 1024,
    });
  });

  it('maps the Pro subscription validity to camelCase DTO fields', async () => {
    const service = createService();
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          storage_quota: 100,
          basic: { expired: false, expire_date: '2099-01-20T00:00:00.000Z' },
          premium: { expired: true, expire_date: '2026-10-01T00:00:00.000Z' },
        }),
    } as Response);

    const usage = await service.getNamespaceUsage('namespace-id');

    expect(usage.basic).toBeInstanceOf(NamespaceSubscriptionValidityDto);
    expect(usage.basic).toMatchObject({
      expired: false,
      expireDate: '2099-01-20T00:00:00.000Z',
    });
    expect(usage.premium).toBeInstanceOf(NamespaceSubscriptionValidityDto);
    expect(usage.premium).toMatchObject({
      expired: true,
      expireDate: '2026-10-01T00:00:00.000Z',
    });
  });

  it('leaves the subscription validity undefined for older Pro responses', async () => {
    const service = createService();
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ storage_quota: 100 }),
    } as Response);

    const usage = await service.getNamespaceUsage('namespace-id');

    expect(usage.basic).toBeUndefined();
    expect(usage.premium).toBeUndefined();
  });

  it('returns free when the pro backend is not configured', async () => {
    const service = new NamespacesQuotaService({
      get: jest.fn().mockReturnValue(undefined),
    } as unknown as ConfigService);

    expect(service.isProConfigured()).toBe(false);
    await expect(service.getNamespaceTier('namespace-id')).resolves.toBe(
      NamespaceTier.FREE,
    );
  });

  it('delegates usage and tier to localUsageProvider when injected', async () => {
    const localUsageProvider = {
      getNamespaceUsage: jest.fn().mockResolvedValue({
        tier: NamespaceTier.PRO,
        openApiQpsLimit: 3,
        openApiRequestsPer24h: 1000,
      }),
    };
    const service = new NamespacesQuotaService(
      { get: jest.fn().mockReturnValue(undefined) } as unknown as ConfigService,
      localUsageProvider as any,
    );

    expect(service.isProConfigured()).toBe(true);
    await expect(service.getNamespaceTier('namespace-id')).resolves.toBe(
      NamespaceTier.PRO,
    );
    await expect(
      service.getNamespaceUsage('namespace-id'),
    ).resolves.toMatchObject({
      tier: NamespaceTier.PRO,
      openApiQpsLimit: 3,
    });
  });

  it('returns the normalized tier from the existing pro namespace endpoint', async () => {
    const service = createService();
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          namespaces: [
            {
              namespace_id: 'namespace-id',
              tier: 'premium',
              max_parallelism: 3,
            },
          ],
        }),
    } as Response);

    await expect(service.getNamespaceTier('namespace-id')).resolves.toBe(
      NamespaceTier.PRO,
    );
    expect(fetch).toHaveBeenCalledWith(
      'https://pro.example.com/internal/api/v1/pro-namespaces?namespace_ids=namespace-id',
      { headers: {} },
    );
  });

  it('passes through errors from the pro backend', async () => {
    const service = createService();
    const recordException = jest.fn();
    jest.spyOn(trace, 'getActiveSpan').mockReturnValue({
      recordException,
    } as unknown as Span);
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: false,
      status: HttpStatus.SERVICE_UNAVAILABLE,
      statusText: 'Service Unavailable',
      json: () =>
        Promise.resolve({
          message: 'Pro service is unavailable',
          code: 'PRO_SERVICE_UNAVAILABLE',
        }),
    } as Response);

    await expect(
      service.getNamespaceTier('namespace-id'),
    ).rejects.toMatchObject({
      code: 'PRO_SERVICE_UNAVAILABLE',
      message: 'Pro service is unavailable',
      status: HttpStatus.SERVICE_UNAVAILABLE,
    });
    expect(recordException).toHaveBeenCalledTimes(1);
  });

  it('throws when the pro backend response cannot be parsed', async () => {
    const service = createService();
    const error = new Error('invalid json');
    const recordException = jest.fn();
    jest.spyOn(trace, 'getActiveSpan').mockReturnValue({
      recordException,
    } as unknown as Span);
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: () => Promise.reject(error),
    } as Response);

    await expect(service.getNamespaceTier('namespace-id')).rejects.toBe(error);
    expect(recordException).toHaveBeenCalledWith(error);
  });

  it('normalizes basic to free when the pro backend returns legacy basic tier', async () => {
    const service = createService();
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          namespaces: [
            {
              namespace_id: 'namespace-id',
              tier: 'basic',
              max_parallelism: 1,
            },
          ],
        }),
    } as Response);

    await expect(service.getNamespaceTier('namespace-id')).resolves.toBe(
      NamespaceTier.FREE,
    );
  });
});
