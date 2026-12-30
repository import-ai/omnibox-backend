import { NamespaceTier } from 'omniboxd/namespaces/dto/namespace-tier.enum';
import { NamespacesQuotaService } from 'omniboxd/namespaces/namespaces-quota.service';

import { ResourceRevisionService } from './resource-revision.service';

describe('ResourceRevisionService', () => {
  const createService = (options: {
    proConfigured: boolean;
    versionHistoryLimit?: number;
  }) => {
    const revisionRepository = {
      manager: {
        getRepository: jest.fn().mockReturnValue({
          findOne: jest.fn().mockResolvedValue(null),
        }),
      },
    };
    const namespacesQuotaMock = {
      isProConfigured: jest.fn().mockReturnValue(options.proConfigured),
      getNamespaceUsage: jest.fn().mockResolvedValue({
        tier: NamespaceTier.FREE,
        versionHistoryLimit: options.versionHistoryLimit ?? 1,
      }),
    };

    return {
      service: new ResourceRevisionService(
        revisionRepository as any,
        namespacesQuotaMock as unknown as NamespacesQuotaService,
      ),
      namespacesQuotaMock,
    };
  };

  it('returns 3 in standalone mode without pro', async () => {
    const { service, namespacesQuotaMock } = createService({
      proConfigured: false,
    });
    await expect(service.historyLimit('ns-1')).resolves.toBe(3);
    expect(namespacesQuotaMock.getNamespaceUsage).not.toHaveBeenCalled();
  });

  it.each([
    [1, 'free'],
    [3, 'go'],
    [100, 'pro'],
    [100, 'max'],
  ])(
    'returns versionHistoryLimit=%i when pro is configured (%s)',
    async (limit) => {
      const { service } = createService({
        proConfigured: true,
        versionHistoryLimit: limit,
      });
      await expect(service.historyLimit('ns-1')).resolves.toBe(limit);
    },
  );
});
