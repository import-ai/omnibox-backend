import * as dns from 'node:dns/promises';

import {
  assertSafeTargetUrl,
  createSafeLookup,
  createSafeProxyDispatcher,
  isPublicIp,
  isSsrfBlockedError,
  resolveSafeAddresses,
  SsrfBlockedError,
  validateStaticRssUrl,
} from 'omniboxd/rss/rss-ssrf-guard';

describe('rss-ssrf-guard', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('isPublicIp', () => {
    it.each([
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '172.15.255.255',
      '172.32.0.1',
      '100.63.255.255',
      '100.128.0.1',
      '192.167.255.255',
      '192.169.0.1',
      '2606:2800:220:1:248:1893:25c8:1946',
      '2001:4860:4860::8888',
      '::ffff:93.184.216.34',
      '::ffff:5db8:d822',
    ])('allows public IP %s', (ip) => {
      expect(isPublicIp(ip)).toBe(true);
    });

    it.each([
      // IPv4 blocked ranges
      '0.0.0.0',
      '0.1.2.3',
      '10.0.0.1',
      '10.255.255.255',
      '100.64.0.1',
      '100.100.100.200',
      '100.127.255.254',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '169.254.0.1',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.1',
      '192.0.2.1',
      '192.88.99.1',
      '192.168.0.1',
      '192.168.255.255',
      '198.18.0.1',
      '198.19.255.255',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '239.255.255.255',
      '240.0.0.1',
      '255.255.255.255',
      // IPv6 non-public and special ranges
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:10.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:192.168.1.1',
      '::ffff:0:127.0.0.1',
      '64:ff9b::127.0.0.1',
      '64:ff9b:1::1',
      '100::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'fe80::1%eth0',
      'fec0::1',
      'ff02::1',
      '2001::1',
      '2001:2::1',
      '2001:10::1',
      '2001:20::1',
      '2001:db8::1',
      '3fff::1',
      '2002:7f00:0001::1',
      // Invalid
      '',
      'not-an-ip',
      '2001:4860:4860::8888%eth0',
    ])('blocks non-public or invalid IP %s', (ip) => {
      expect(isPublicIp(ip)).toBe(false);
    });
  });

  describe('validateStaticRssUrl', () => {
    it.each([
      'https://example.com/feed.xml',
      'http://93.184.216.34/rss.xml',
      'https://[2606:2800:220:1:248:1893:25c8:1946]/atom.xml',
      'https://feeds.example.org./rss',
    ])('allows valid public URL %s', (url) => {
      expect(validateStaticRssUrl(url)).toBeInstanceOf(URL);
    });

    it.each([
      'ftp://example.com/feed.xml',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'http://user:pass@example.com/feed.xml',
      'http://public.example.com@127.0.0.1/feed.xml',
      'http://localhost/rss.xml',
      'http://localhost./rss.xml',
      'http://sub.localhost/rss.xml',
      'http://printer.local/rss.xml',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://router.home.arpa/rss.xml',
      'http://minio:9000/rss.xml',
      'http://postgres:5432/',
      'http://127.0.0.1/rss.xml',
      'http://127.1/rss.xml',
      'http://0x7f000001/rss.xml',
      'http://2130706433/rss.xml',
      'http://0177.0.0.1/rss.xml',
      'http://[::1]/rss.xml',
      'http://[::ffff:127.0.0.1]/rss.xml',
      'http://[::ffff:7f00:1]/rss.xml',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://10.0.0.1/rss.xml',
      'http://192.168.1.1/rss.xml',
      'not-a-url',
    ])('blocks unsafe URL %s', (url) => {
      expect(() => validateStaticRssUrl(url)).toThrow(SsrfBlockedError);
    });
  });

  describe('assertSafeTargetUrl', () => {
    it('allows a domain whose A and AAAA records are all public', async () => {
      jest.spyOn(dns, 'lookup').mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ] as any);

      const url = await assertSafeTargetUrl('https://example.com/feed');
      expect(url.hostname).toBe('example.com');
    });

    it('blocks when any DNS record resolves to a non-public address', async () => {
      jest.spyOn(dns, 'lookup').mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ] as any);

      await expect(
        assertSafeTargetUrl('https://dual.example.com/feed'),
      ).rejects.toThrow(SsrfBlockedError);
    });

    it('blocks when DNS returns no records or throws', async () => {
      jest.spyOn(dns, 'lookup').mockResolvedValue([] as any);
      await expect(
        assertSafeTargetUrl('https://empty.example.com/feed'),
      ).rejects.toThrow(SsrfBlockedError);

      jest
        .spyOn(dns, 'lookup')
        .mockRejectedValue(
          Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }),
        );
      await expect(
        assertSafeTargetUrl('https://missing.example.com/feed'),
      ).rejects.toThrow(SsrfBlockedError);
    });

    it('skips DNS lookup for public IP literals', async () => {
      const lookupSpy = jest.spyOn(dns, 'lookup');
      const url = await assertSafeTargetUrl('http://93.184.216.34/feed');
      expect(url.hostname).toBe('93.184.216.34');
      expect(lookupSpy).not.toHaveBeenCalled();
    });
  });

  describe('createSafeLookup', () => {
    it('supports both all:true and single-address callbacks with family filtering', async () => {
      jest.spyOn(dns, 'lookup').mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ] as any);
      const safeLookup = createSafeLookup();

      const allResult = await new Promise<any>((resolve, reject) => {
        safeLookup('example.com', { all: true }, (err, addresses) => {
          if (err) reject(err);
          else resolve(addresses);
        });
      });
      expect(allResult).toHaveLength(2);

      const v6Result = await new Promise<[string, number | undefined]>(
        (resolve, reject) => {
          safeLookup('example.com', { family: 6 }, (err, address, family) => {
            if (err) reject(err);
            else resolve([address as string, family]);
          });
        },
      );
      expect(v6Result).toEqual(['2606:2800:220:1:248:1893:25c8:1946', 6]);
    });

    it('rejects DNS rebinding to a private IP with SsrfBlockedError', async () => {
      jest
        .spyOn(dns, 'lookup')
        .mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as any);
      const safeLookup = createSafeLookup();

      const err = await new Promise<Error | null>((resolve) => {
        safeLookup('rebind.example.com', { family: 4 }, (cbErr) => {
          resolve(cbErr);
        });
      });
      expect(err).toBeInstanceOf(SsrfBlockedError);
    });

    it('returns ENOTFOUND when no record matches the requested family', async () => {
      jest
        .spyOn(dns, 'lookup')
        .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);
      const safeLookup = createSafeLookup();

      const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
        safeLookup('v4only.example.com', { family: 6 }, (cbErr) => {
          resolve(cbErr);
        });
      });
      expect(err?.code).toBe('ENOTFOUND');
    });
  });

  describe('resolveSafeAddresses', () => {
    it('returns validated public IP literals without calling DNS', async () => {
      const lookupSpy = jest.spyOn(dns, 'lookup');
      await expect(resolveSafeAddresses('93.184.216.34')).resolves.toEqual([
        { address: '93.184.216.34', family: 4 },
      ]);
      expect(lookupSpy).not.toHaveBeenCalled();
    });

    it('rejects non-public IP literals and mixed public/private DNS results', async () => {
      await expect(resolveSafeAddresses('127.0.0.1')).rejects.toThrow(
        SsrfBlockedError,
      );
      jest.spyOn(dns, 'lookup').mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ] as any);
      await expect(resolveSafeAddresses('mixed.example.com')).rejects.toThrow(
        SsrfBlockedError,
      );
    });
  });

  describe('createSafeProxyDispatcher', () => {
    it('fails closed on unsupported proxy protocols', () => {
      expect(() =>
        createSafeProxyDispatcher('socks5://127.0.0.1:1080'),
      ).toThrow('Unsupported proxy protocol: socks5:');
    });
  });

  describe('isSsrfBlockedError', () => {
    it('detects direct SsrfBlockedError and errors wrapped in TypeError.cause', () => {
      const direct = new SsrfBlockedError('blocked');
      const wrapped = new TypeError('fetch failed', { cause: direct });
      const nested = new Error('outer', { cause: wrapped });
      const aggregate = new AggregateError([new Error('other'), direct], 'agg');

      expect(isSsrfBlockedError(direct)).toBe(true);
      expect(isSsrfBlockedError(wrapped)).toBe(true);
      expect(isSsrfBlockedError(nested)).toBe(true);
      expect(isSsrfBlockedError(aggregate)).toBe(true);
      expect(isSsrfBlockedError(new Error('network error'))).toBe(false);
      expect(isSsrfBlockedError(null)).toBe(false);
    });
  });
});
