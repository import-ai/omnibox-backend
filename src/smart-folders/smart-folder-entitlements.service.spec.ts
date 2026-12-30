import { NamespaceTier } from 'omniboxd/namespaces/dto/namespace-tier.enum';
import { NamespacesQuotaService } from 'omniboxd/namespaces/namespaces-quota.service';
import { SmartFolderEntitlementsService } from 'omniboxd/smart-folders/smart-folder-entitlements.service';

describe('SmartFolderEntitlementsService', () => {
  const createService = (usage: Record<string, unknown>) => {
    const qb = {
      innerJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getCount: jest.fn().mockResolvedValue(0),
    };
    const repo = {
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    };
    const namespacesQuotaService = {
      getNamespaceUsage: jest.fn().mockResolvedValue(usage),
    } as unknown as NamespacesQuotaService;
    return new SmartFolderEntitlementsService(
      repo as any,
      namespacesQuotaService,
    );
  };

  it.each([
    [NamespaceTier.FREE, 1, 3],
    [NamespaceTier.GO, -1, 3],
    [NamespaceTier.PRO, -1, 10],
    [NamespaceTier.MAX, -1, 10],
  ])(
    'returns tier=%s directly from namespace usage',
    async (tier, folderLimit, ruleLimit) => {
      const service = createService({
        tier,
        smartFolderPrivateLimit: folderLimit,
        smartFolderTeamLimit: folderLimit,
        smartFolderRuleLimit: ruleLimit,
        trashRetentionDays: 30,
      });

      const result = await service.getEntitlements('ns-1', 'user-1');
      expect(result.tier).toBe(tier);
      expect(result.privateLimit).toBe(folderLimit);
      expect(result.ruleLimit).toBe(ruleLimit);
    },
  );
});
