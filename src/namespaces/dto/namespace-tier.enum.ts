export enum NamespaceTier {
  FREE = 'free',
  GO = 'go',
  PRO = 'pro',
  MAX = 'max',
  BASIC = 'basic',
  PREMIUM = 'premium',
}

export const TIER_ORDER: readonly NamespaceTier[] = [
  NamespaceTier.FREE,
  NamespaceTier.GO,
  NamespaceTier.PRO,
  NamespaceTier.MAX,
] as const;

export function normalizeNamespaceTier(tier?: string | null): NamespaceTier {
  switch (tier) {
    case NamespaceTier.FREE:
    case NamespaceTier.BASIC:
      return NamespaceTier.FREE;
    case NamespaceTier.GO:
      return NamespaceTier.GO;
    case NamespaceTier.PRO:
    case NamespaceTier.PREMIUM:
      return NamespaceTier.PRO;
    case NamespaceTier.MAX:
      return NamespaceTier.MAX;
    default:
      return NamespaceTier.FREE;
  }
}

export function tierRank(tier?: string | null): number {
  const normalized = normalizeNamespaceTier(tier);
  const index = TIER_ORDER.indexOf(normalized);
  return index >= 0 ? index : 0;
}

export function nextTier(tier?: string | null): NamespaceTier {
  const rank = tierRank(tier);
  return TIER_ORDER[Math.min(rank + 1, TIER_ORDER.length - 1)];
}
