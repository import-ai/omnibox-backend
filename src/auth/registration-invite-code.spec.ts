import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createCache } from 'cache-manager';
import { Keyv } from 'keyv';
import { I18nService } from 'nestjs-i18n';
import { AtomicMemoryCache, CacheService } from 'omniboxd/common/cache.service';

import { OtpService } from './otp.service';
import { parseRegistrationInviteCode } from './registration-invite-code';
import { SocialService } from './social.service';

function buildCache() {
  const records = new Map<string, unknown>();
  return {
    set: (namespace: string, key: string, value: unknown) =>
      records.set(namespace + key, value),
    get: (namespace: string, key: string) => records.get(namespace + key),
    delete: (namespace: string, key: string) => records.delete(namespace + key),
    consume: (namespace: string, key: string) =>
      records.delete(namespace + key),
  };
}

const i18n = { t: (key: string) => key } as I18nService;

describe('registration invite code transport', () => {
  it('accepts exactly six ASCII digits and preserves leading zeroes', () => {
    expect(parseRegistrationInviteCode('000001')).toBe('000001');
    for (const invalid of [
      null,
      '',
      '12345',
      '1234567',
      '１２３４５６',
      '000001 ',
      ['000001'],
      123456,
    ]) {
      expect(parseRegistrationInviteCode(invalid)).toBeUndefined();
    }
  });

  it('reads each OTP intent only from the matching verified challenge', async () => {
    const otp = new OtpService(
      new JwtService({ secret: 'test-signing-key' }),
      buildCache() as never,
      i18n,
      { consume: jest.fn() } as never,
    );
    const email = 'alice@example.com';
    const phone = '+8613800000000';
    const challenge = await otp.generateOtp(email, 'email', '000001');
    const sms = await otp.generateOtp(phone, 'sms', '000002');
    await expect(otp.verifyOtp(email, 'invalid')).rejects.toThrow();
    await expect(otp.verifyMagicToken(challenge.magicToken)).resolves.toEqual({
      contact: email,
      registrationInviteCode: '000001',
    });
    await expect(otp.verifyOtp(email, challenge.code)).rejects.toThrow();
    await expect(otp.verifyOtp(phone, sms.code)).resolves.toEqual({
      contact: phone,
      registrationInviteCode: '000002',
    });
    const retry = await otp.generateOtp(email);
    await expect(otp.verifyMagicToken(retry.magicToken)).resolves.toEqual({
      contact: email,
      registrationInviteCode: undefined,
    });
  });

  it('keeps the original invite for the same verified identity on retry and rejects other identities', async () => {
    const social = new SocialService(
      {} as never,
      i18n,
      new CacheService(
        createCache({ stores: [new Keyv({ store: new AtomicMemoryCache() })] }),
        new ConfigService({ ENV: 'test' }),
      ),
      {} as never,
    );
    const a = await social.generateState('weixin', '', '', undefined, '000001');
    const b = await social.generateState('weixin', '', '', undefined, '000002');
    const first = (await social.getState(a))!;
    const second = (await social.getState(b))!;
    const callbacks = await Promise.allSettled([
      social.claimRegistrationInvite(a, first, 'alice'),
      social.claimRegistrationInvite(a, first, 'alice'),
      social.claimRegistrationInvite(a, first, 'bob'),
    ]);
    expect(callbacks).toEqual([
      { status: 'fulfilled', value: '000001' },
      { status: 'fulfilled', value: '000001' },
      {
        status: 'rejected',
        reason: expect.objectContaining({ code: 'INVALID_STATE_IDENTIFIER' }),
      },
    ]);
    await expect(
      social.claimRegistrationInvite(a, first, 'alice'),
    ).resolves.toBe('000001');
    await expect(
      social.claimRegistrationInvite(b, second, 'bob'),
    ).resolves.toBe('000002');
  });
});
