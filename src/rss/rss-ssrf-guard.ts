import { LookupAddress } from 'node:dns';
import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import { Duplex } from 'node:stream';
import * as tls from 'node:tls';

import { registerDecorator, ValidationOptions } from 'class-validator';
import * as undici from 'undici';

const PROXY_CONNECT_TIMEOUT_MS = 10_000;

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

export function isSsrfBlockedError(err: unknown): boolean {
  const stack: unknown[] = [err];
  const seen = new Set<unknown>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== 'object' || seen.has(current)) {
      continue;
    }
    if (current instanceof SsrfBlockedError) {
      return true;
    }
    seen.add(current);
    const obj = current as { cause?: unknown; errors?: unknown[] };
    if (obj.cause !== undefined) {
      stack.push(obj.cause);
    }
    if (Array.isArray(obj.errors)) {
      for (const inner of obj.errors) {
        stack.push(inner);
      }
    }
  }
  return false;
}

function parseIpv4ToUint32(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (
    ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
  );
}

function ipv4Cidr(cidr: string): [number, number] {
  const [base, prefixStr] = cidr.split('/');
  const prefix = Number(prefixStr);
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  const start = (parseIpv4ToUint32(base) & mask) >>> 0;
  const end = (start | (~mask >>> 0)) >>> 0;
  return [start, end];
}

const BLOCKED_IPV4_RANGES: ReadonlyArray<[number, number]> = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
].map(ipv4Cidr);

function isPublicIpv4Int(value: number): boolean {
  for (const [start, end] of BLOCKED_IPV4_RANGES) {
    if (value >= start && value <= end) {
      return false;
    }
  }
  return true;
}

function parseIpv6ToBigInt(ip: string): bigint | null {
  const halves = ip.split('::');
  if (halves.length > 2) {
    return null;
  }

  const parseSide = (side: string): number[] | null => {
    if (!side) {
      return [];
    }
    const groups: number[] = [];
    const tokens = side.split(':');
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.includes('.')) {
        if (i !== tokens.length - 1 || !net.isIPv4(token)) {
          return null;
        }
        const v4 = parseIpv4ToUint32(token);
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) {
          return null;
        }
        groups.push(parseInt(token, 16));
      }
    }
    return groups;
  };

  const left = parseSide(halves[0]);
  if (!left) {
    return null;
  }

  let groups: number[];
  if (halves.length === 2) {
    const right = parseSide(halves[1]);
    if (!right) {
      return null;
    }
    const missing = 8 - (left.length + right.length);
    if (missing < 1) {
      return null;
    }
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) {
      return null;
    }
    groups = left;
  }

  let result = 0n;
  for (const group of groups) {
    result = (result << 16n) | BigInt(group);
  }
  return result;
}

function ipv6Cidr(cidr: string): [bigint, bigint] {
  const [base, prefixStr] = cidr.split('/');
  const prefix = BigInt(Number(prefixStr));
  const allOnes = (1n << 128n) - 1n;
  const shift = 128n - prefix;
  const mask = prefix === 0n ? 0n : (allOnes << shift) & allOnes;
  const baseVal = parseIpv6ToBigInt(base);
  if (baseVal === null) {
    throw new Error(`Invalid IPv6 CIDR base: ${cidr}`);
  }
  const start = baseVal & mask;
  const end = start | (allOnes ^ mask);
  return [start, end];
}

const IPV4_MAPPED_IPV6_RANGE = ipv6Cidr('::ffff:0:0/96');
const GLOBAL_UNICAST_IPV6_RANGE = ipv6Cidr('2000::/3');
const BLOCKED_GLOBAL_UNICAST_IPV6_RANGES: ReadonlyArray<[bigint, bigint]> = [
  '2001::/32',
  '2001:2::/48',
  '2001:10::/28',
  '2001:20::/28',
  '2001:db8::/32',
  '3fff::/20',
  '2002::/16',
].map(ipv6Cidr);

export function isPublicIp(rawIp: string): boolean {
  if (!rawIp || rawIp.includes('%')) {
    return false;
  }
  const ipVersion = net.isIP(rawIp);
  if (ipVersion === 4) {
    return isPublicIpv4Int(parseIpv4ToUint32(rawIp));
  }
  if (ipVersion === 6) {
    const value = parseIpv6ToBigInt(rawIp);
    if (value === null) {
      return false;
    }
    if (
      value >= IPV4_MAPPED_IPV6_RANGE[0] &&
      value <= IPV4_MAPPED_IPV6_RANGE[1]
    ) {
      return isPublicIpv4Int(Number(value & 0xffffffffn));
    }
    if (
      value < GLOBAL_UNICAST_IPV6_RANGE[0] ||
      value > GLOBAL_UNICAST_IPV6_RANGE[1]
    ) {
      return false;
    }
    for (const [start, end] of BLOCKED_GLOBAL_UNICAST_IPV6_RANGES) {
      if (value >= start && value <= end) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function normalizeHost(hostname: string): string {
  let host = hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  return host.replace(/\.+$/, '');
}

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
];

export function validateStaticRssUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError('Invalid RSS URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(`Unsupported protocol: ${parsed.protocol}`);
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new SsrfBlockedError('Credentials in RSS URL are not allowed');
  }

  const host = normalizeHost(parsed.hostname);
  if (!host) {
    throw new SsrfBlockedError('Missing hostname in RSS URL');
  }

  if (
    host === 'localhost' ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    throw new SsrfBlockedError(`Blocked internal hostname: ${host}`);
  }

  if (net.isIP(host) !== 0) {
    if (!isPublicIp(host)) {
      throw new SsrfBlockedError(`Blocked non-public IP address: ${host}`);
    }
    return parsed;
  }

  if (host.includes(':') || !host.includes('.')) {
    throw new SsrfBlockedError(`Blocked non-FQDN hostname: ${host}`);
  }

  return parsed;
}

export async function resolveSafeAddresses(
  hostname: string,
): Promise<LookupAddress[]> {
  const host = normalizeHost(hostname);
  if (!host) {
    throw new SsrfBlockedError('Missing hostname');
  }

  const ipVersion = net.isIP(host);
  if (ipVersion !== 0) {
    if (!isPublicIp(host)) {
      throw new SsrfBlockedError(`Blocked non-public IP address: ${host}`);
    }
    return [{ address: host, family: ipVersion }];
  }

  let records: LookupAddress[];
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new SsrfBlockedError(`Failed to resolve hostname: ${host}`);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new SsrfBlockedError(`No DNS records found for hostname: ${host}`);
  }

  for (const record of records) {
    if (!isPublicIp(record.address)) {
      throw new SsrfBlockedError(
        `Blocked non-public resolved address for hostname: ${host}`,
      );
    }
  }

  return records;
}

export async function assertSafeTargetUrl(rawUrl: string): Promise<URL> {
  const parsed = validateStaticRssUrl(rawUrl);
  await resolveSafeAddresses(parsed.hostname);
  return parsed;
}

export function createSafeLookup(): net.LookupFunction {
  return (hostname, options, callback) => {
    const rawFamily = typeof options === 'number' ? options : options?.family;
    const family =
      rawFamily === 4 || rawFamily === 'IPv4'
        ? 4
        : rawFamily === 6 || rawFamily === 'IPv6'
          ? 6
          : 0;
    const returnAll = typeof options === 'object' && options?.all === true;

    void resolveSafeAddresses(hostname)
      .then((records) => {
        const filtered =
          family === 4 || family === 6
            ? records.filter((record) => record.family === family)
            : records;
        if (filtered.length === 0) {
          const err: NodeJS.ErrnoException = new Error(
            `getaddrinfo ENOTFOUND ${hostname}`,
          );
          err.code = 'ENOTFOUND';
          callback(err, '');
          return;
        }
        if (returnAll) {
          callback(null, filtered);
        } else {
          callback(null, filtered[0].address, filtered[0].family);
        }
      })
      .catch((err: unknown) => {
        callback(
          err instanceof Error
            ? (err as NodeJS.ErrnoException)
            : new Error(String(err)),
          '',
        );
      });
  };
}

function safeDestroySocket(socket?: Duplex | null): void {
  if (!socket) {
    return;
  }
  // undici removes all listeners from upgraded sockets; attach a no-op error
  // handler before destroying so late socket errors do not crash the process.
  socket.on('error', () => undefined);
  socket.destroy();
}

export function createSafeProxyDispatcher(
  proxyUrl: string,
  tlsOptions?: Pick<tls.ConnectionOptions, 'ca'>,
): { dispatcher: undici.Dispatcher; close: () => Promise<void> } {
  const parsedProxy = new URL(proxyUrl);
  if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
    throw new Error(`Unsupported proxy protocol: ${parsedProxy.protocol}`);
  }

  const proxyHeaders: Record<string, string> = {};
  if (parsedProxy.username !== '' || parsedProxy.password !== '') {
    const credentials = `${decodeURIComponent(parsedProxy.username)}:${decodeURIComponent(parsedProxy.password)}`;
    proxyHeaders['proxy-authorization'] =
      `Basic ${Buffer.from(credentials).toString('base64')}`;
  }

  const proxyPool = new undici.Pool(parsedProxy.origin, {
    connectTimeout: PROXY_CONNECT_TIMEOUT_MS,
    headersTimeout: PROXY_CONNECT_TIMEOUT_MS,
  });

  const innerAgent = new undici.Agent({
    connect: (opts, callback) => {
      let settled = false;
      const done = (
        err: Error | null,
        socket: net.Socket | tls.TLSSocket | null,
      ) => {
        if (settled) {
          if (socket) {
            safeDestroySocket(socket);
          }
          return;
        }
        settled = true;
        if (err) {
          callback(err, null);
        } else if (socket) {
          callback(null, socket);
        } else {
          callback(new Error('Proxy connect produced no socket'), null);
        }
      };

      void (async () => {
        try {
          const rawHost = normalizeHost(opts.hostname);
          const targetPort =
            opts.port || (opts.protocol === 'https:' ? '443' : '80');
          const addresses = await resolveSafeAddresses(rawHost);
          const ordered = [...addresses].sort(
            (a, b) => (a.family === 4 ? 0 : 1) - (b.family === 4 ? 0 : 1),
          );

          let lastError: Error | null = null;
          for (const addr of ordered) {
            const authority =
              addr.family === 6
                ? `[${addr.address}]:${targetPort}`
                : `${addr.address}:${targetPort}`;

            let connectRes: undici.Dispatcher.ConnectData;
            try {
              connectRes = await proxyPool.connect({
                path: authority,
                headers: {
                  ...proxyHeaders,
                  host: authority,
                },
                signal: AbortSignal.timeout(PROXY_CONNECT_TIMEOUT_MS),
              });
            } catch (err) {
              lastError = err instanceof Error ? err : new Error(String(err));
              continue;
            }

            const { statusCode, socket } = connectRes;
            if (statusCode !== 200) {
              safeDestroySocket(socket);
              lastError = new Error(
                `Proxy CONNECT failed with status ${statusCode}`,
              );
              continue;
            }

            if (opts.protocol === 'https:') {
              const isIpLiteral = net.isIP(rawHost) !== 0;
              const tlsSocket = await new Promise<tls.TLSSocket>(
                (resolve, reject) => {
                  let finished = false;
                  const upgradedSocket = tls.connect({
                    socket,
                    ...(isIpLiteral
                      ? {}
                      : { servername: opts.servername || rawHost }),
                    checkServerIdentity: (_host, cert) =>
                      tls.checkServerIdentity(rawHost, cert),
                    ...(tlsOptions?.ca ? { ca: tlsOptions.ca } : {}),
                  });

                  const finish = (
                    tlsErr: Error | null,
                    upgraded?: tls.TLSSocket,
                  ) => {
                    if (finished) {
                      return;
                    }
                    finished = true;
                    clearTimeout(timer);
                    upgradedSocket.off('secureConnect', onSecureConnect);
                    upgradedSocket.off('error', onError);
                    upgradedSocket.off('close', onClose);
                    if (tlsErr || !upgraded) {
                      safeDestroySocket(upgradedSocket);
                      safeDestroySocket(socket);
                      reject(tlsErr ?? new Error('TLS handshake failed'));
                    } else {
                      resolve(upgraded);
                    }
                  };

                  const onSecureConnect = () => finish(null, upgradedSocket);
                  const onError = (tlsErr: Error) => finish(tlsErr);
                  const onClose = () =>
                    finish(new Error('TLS socket closed before handshake'));

                  const timer = setTimeout(() => {
                    finish(new Error('TLS handshake timed out'));
                  }, PROXY_CONNECT_TIMEOUT_MS);

                  upgradedSocket.once('secureConnect', onSecureConnect);
                  upgradedSocket.once('error', onError);
                  upgradedSocket.once('close', onClose);
                },
              );
              done(null, tlsSocket);
              return;
            }

            if (!(socket instanceof net.Socket)) {
              safeDestroySocket(socket);
              lastError = new Error('Proxy CONNECT returned non-Socket stream');
              continue;
            }

            done(null, socket);
            return;
          }

          done(
            lastError ?? new Error(`Proxy CONNECT failed for ${rawHost}`),
            null,
          );
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)), null);
        }
      })();
    },
  });

  return {
    dispatcher: innerAgent,
    close: async () => {
      await Promise.allSettled([innerAgent.close(), proxyPool.close()]);
    },
  };
}

export function IsSafeRssUrl(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isSafeRssUrl',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown): boolean {
          if (typeof value !== 'string') {
            return false;
          }
          try {
            validateStaticRssUrl(value);
            return true;
          } catch {
            return false;
          }
        },
      },
    });
  };
}
