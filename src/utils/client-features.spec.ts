import { isLegacyMobileClient, supportsClientFeature } from './client-features';

describe('client-features', () => {
  it('supports harmony platform alongside android and ios', () => {
    expect(
      supportsClientFeature(
        {
          'x-client-platform': 'harmony',
          'x-client-version': '0.1.60',
        },
        'commercializationV11',
      ),
    ).toBe(true);
    expect(
      supportsClientFeature(
        {
          'x-client-platform': 'harmony',
          'x-client-version': '0.1.59',
        },
        'commercializationV11',
      ),
    ).toBe(false);
  });

  it('detects legacy mobile clients only for ios, android, and harmony below threshold', () => {
    expect(
      isLegacyMobileClient(
        { 'x-client-platform': 'ios', 'x-client-version': '0.1.55' },
        'commercializationV11',
      ),
    ).toBe(true);
    expect(
      isLegacyMobileClient(
        { 'x-client-platform': 'android', 'x-client-version': '0.1.59' },
        'commercializationV11',
      ),
    ).toBe(true);
    expect(
      isLegacyMobileClient(
        { 'x-client-platform': 'harmony', 'x-client-version': '0.1.59' },
        'commercializationV11',
      ),
    ).toBe(true);
    expect(
      isLegacyMobileClient(
        { 'x-client-platform': 'ios' },
        'commercializationV11',
      ),
    ).toBe(true);
    expect(
      isLegacyMobileClient(
        { 'x-client-platform': 'ios', 'x-client-version': 'invalid' },
        'commercializationV11',
      ),
    ).toBe(true);
  });

  it('returns false for 1.1+ mobile clients and non-mobile clients', () => {
    expect(
      isLegacyMobileClient(
        { 'x-client-platform': 'ios', 'x-client-version': '0.1.60' },
        'commercializationV11',
      ),
    ).toBe(false);
    expect(
      isLegacyMobileClient(
        { 'x-client-platform': 'android', 'x-client-version': '0.2.0' },
        'commercializationV11',
      ),
    ).toBe(false);
    expect(
      isLegacyMobileClient(
        { 'x-client-platform': 'harmony', 'x-client-version': '0.1.60' },
        'commercializationV11',
      ),
    ).toBe(false);
    expect(
      isLegacyMobileClient(
        { 'x-client-platform': 'web' },
        'commercializationV11',
      ),
    ).toBe(false);
    expect(
      isLegacyMobileClient(
        { 'x-client-platform': 'desktop', 'x-client-version': '0.1.0' },
        'commercializationV11',
      ),
    ).toBe(false);
    expect(isLegacyMobileClient({}, 'commercializationV11')).toBe(false);
  });
});
