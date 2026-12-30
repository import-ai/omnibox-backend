import type { IncomingHttpHeaders } from 'node:http';

// Add feature thresholds here; never use client versions as authorization.
export const MINIMUM_APP_VERSIONS = {
  conversationImages: { android: '0.1.50', ios: '0.1.50', harmony: '0.1.50' },
  captcha: { android: '0.1.52', ios: '0.1.52', harmony: '0.1.52' },
  wechatOaInviteTask: { android: '0.1.55', ios: '0.1.55', harmony: '0.1.55' },
  commercializationV11: { android: '0.1.60', ios: '0.1.60', harmony: '0.1.60' },
} as const;

type MobileClientPlatform = 'android' | 'ios' | 'harmony';

function isMobileClientPlatform(
  platform: string | string[] | undefined,
): platform is MobileClientPlatform {
  return platform === 'android' || platform === 'ios' || platform === 'harmony';
}

export function supportsClientFeature(
  headers: IncomingHttpHeaders,
  feature: keyof typeof MINIMUM_APP_VERSIONS,
): boolean {
  const platform = headers['x-client-platform'];
  if (platform === 'web') return true;
  if (!isMobileClientPlatform(platform)) return false;

  const version = headers['x-client-version'];
  // Unknown/malformed/prerelease versions use the legacy representation.
  if (
    typeof version !== 'string' ||
    !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version)
  ) {
    return false;
  }
  const current = version.split('.').map(Number);
  const minimum = MINIMUM_APP_VERSIONS[feature][platform]
    .split('.')
    .map(Number);
  for (let index = 0; index < minimum.length; index++) {
    if (current[index] !== minimum[index])
      return current[index] > minimum[index];
  }
  return true;
}

export function isLegacyMobileClient(
  headers: IncomingHttpHeaders,
  feature: keyof typeof MINIMUM_APP_VERSIONS,
): boolean {
  if (!isMobileClientPlatform(headers['x-client-platform'])) {
    return false;
  }
  return !supportsClientFeature(headers, feature);
}
