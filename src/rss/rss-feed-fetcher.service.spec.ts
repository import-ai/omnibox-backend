import { execFileSync } from 'node:child_process';
import * as dns from 'node:dns/promises';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Duplex } from 'node:stream';
import * as tls from 'node:tls';

import { ConfigService } from '@nestjs/config';
import { RssFeedFetcherService } from 'omniboxd/rss/rss-feed-fetcher.service';
import * as rssSsrfGuard from 'omniboxd/rss/rss-ssrf-guard';
import { SsrfBlockedError } from 'omniboxd/rss/rss-ssrf-guard';
import * as undici from 'undici';

const RSS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Example RSS Feed</title>
    <link>https://example.com</link>
    <description>Example</description>
  </channel>
</rss>`;

function mockResponse(
  body: ReadableStream<Uint8Array> | null,
  overrides: Partial<{
    ok: boolean;
    status: number;
    headers: Headers;
    text: () => Promise<string>;
  }> = {},
): undici.Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    body,
    text: () => Promise.resolve(RSS_XML),
    ...overrides,
  } as unknown as undici.Response;
}

function makeService(proxyUrl = ''): RssFeedFetcherService {
  const config = {
    get: (key: string, fallback = '') =>
      key === 'OB_GLOBAL_PROXY' ? proxyUrl : fallback,
  } as unknown as ConfigService;
  return new RssFeedFetcherService(config);
}

interface ClosableServer {
  port: number;
  close: () => Promise<void>;
}

async function startHttpServer(
  handler: http.RequestListener,
): Promise<ClosableServer> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as net.AddressInfo;
  return {
    port: address.port,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startHttpsServer(
  cert: Buffer,
  key: Buffer,
  handler: http.RequestListener,
  observedSni: string[],
): Promise<ClosableServer> {
  const sockets = new Set<Duplex>();
  const server = https.createServer(
    {
      cert,
      key,
      SNICallback: (servername, cb) => {
        observedSni.push(servername);
        cb(null, tls.createSecureContext({ cert, key }));
      },
    },
    handler,
  );
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as net.AddressInfo;
  return {
    port: address.port,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface ConnectProxy extends ClosableServer {
  connectTargets: string[];
}

async function startConnectProxy(
  routes: Map<string, { host: string; port: number }>,
): Promise<ConnectProxy> {
  const sockets = new Set<net.Socket>();
  const connectTargets: string[] = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  server.on('connect', (req, clientSocket, head) => {
    const target = req.url ?? '';
    connectTargets.push(target);
    const route = routes.get(target);
    if (!route) {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSocket.end();
      return;
    }

    const upstream = net.connect(route.port, route.host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.once('close', () => sockets.delete(upstream));
    upstream.on('error', () => {
      clientSocket.destroy();
    });
    clientSocket.on('error', () => {
      upstream.destroy();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as net.AddressInfo;
  return {
    port: address.port,
    connectTargets,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function generateSelfSignedCert(
  dir: string,
  name: string,
  sanDns: string,
): { cert: Buffer; key: Buffer } {
  const keyPath = path.join(dir, `${name}.key`);
  const certPath = path.join(dir, `${name}.crt`);
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      `/CN=${sanDns}`,
      '-addext',
      `subjectAltName=DNS:${sanDns}`,
    ],
    { stdio: 'ignore' },
  );
  return {
    cert: fs.readFileSync(certPath),
    key: fs.readFileSync(keyPath),
  };
}

describe('RssFeedFetcherService', () => {
  const services: RssFeedFetcherService[] = [];

  const createService = (proxyUrl = '') => {
    const svc = makeService(proxyUrl);
    services.push(svc);
    return svc;
  };

  afterEach(async () => {
    jest.restoreAllMocks();
    while (services.length > 0) {
      await services.pop()!.onModuleDestroy();
    }
  });

  describe('mocked transport behavior', () => {
    beforeEach(() => {
      jest
        .spyOn(dns, 'lookup')
        .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);
    });

    it('streams and parses a feed body', async () => {
      const body = new TextEncoder().encode(RSS_XML);
      let i = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (i === 0) {
            controller.enqueue(body);
            i += 1;
          } else {
            controller.close();
          }
        },
      });
      jest.spyOn(undici, 'fetch').mockResolvedValue(mockResponse(stream));

      const feed = await createService().fetchAndParse(
        'https://example.com/feed',
      );

      expect(feed?.title).toBe('Example RSS Feed');
    });

    it('stops reading and cancels once the streamed body exceeds the size cap', async () => {
      const oneMib = new Uint8Array(1024 * 1024);
      const totalChunks = 10;
      let pulled = 0;
      const cancel = jest.fn();
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled < totalChunks) {
            pulled += 1;
            controller.enqueue(oneMib);
          } else {
            controller.close();
          }
        },
        cancel() {
          cancel();
        },
      });
      jest.spyOn(undici, 'fetch').mockResolvedValue(mockResponse(stream));

      const feed = await createService().fetchAndParse(
        'https://example.com/big',
      );

      expect(feed).toBeNull();
      expect(pulled).toBeLessThan(totalChunks);
      expect(cancel).toHaveBeenCalled();
    });

    it('blocks static non-public URLs without calling undici.fetch', async () => {
      const fetchSpy = jest.spyOn(undici, 'fetch');

      expect(
        await createService().fetchAndParse('http://127.0.0.1/rss.xml'),
      ).toBeNull();
      expect(
        await createService().fetchAndParse('http://169.254.169.254/latest/'),
      ).toBeNull();
      expect(
        await createService().fetchAndParse('http://minio:9000/rss.xml'),
      ).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('blocks a domain that resolves to a private IP before fetching', async () => {
      jest
        .spyOn(dns, 'lookup')
        .mockResolvedValue([{ address: '10.0.0.5', family: 4 }] as any);
      const fetchSpy = jest.spyOn(undici, 'fetch');

      expect(
        await createService().fetchAndParse(
          'https://internal.example.com/feed',
        ),
      ).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('blocks a 302 redirect to a loopback or private target', async () => {
      const cancel = jest.fn().mockResolvedValue(undefined);
      const fetchSpy = jest.spyOn(undici, 'fetch').mockResolvedValueOnce(
        mockResponse({ cancel } as unknown as ReadableStream<Uint8Array>, {
          ok: false,
          status: 302,
          headers: new Headers({ location: 'http://127.0.0.1:8080/secret' }),
        }),
      );

      expect(
        await createService().fetchAndParse('https://example.com/redirect'),
      ).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalled();
    });

    it('follows valid public redirects up to the limit and rejects chains exceeding 5 hops', async () => {
      const fetchSpy = jest
        .spyOn(undici, 'fetch')
        .mockResolvedValueOnce(
          mockResponse(null, {
            ok: false,
            status: 302,
            headers: new Headers({
              location: 'https://feeds.example.com/final',
            }),
          }),
        )
        .mockResolvedValueOnce(mockResponse(null));

      const feed = await createService().fetchAndParse(
        'https://example.com/start',
      );
      expect(feed?.title).toBe('Example RSS Feed');
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // 6 redirects (exceeding MAX_REDIRECTS = 5)
      fetchSpy.mockReset();
      for (let i = 0; i < 7; i += 1) {
        fetchSpy.mockResolvedValueOnce(
          mockResponse(null, {
            ok: false,
            status: 302,
            headers: new Headers({
              location: `https://example.com/hop-${i + 1}`,
            }),
          }),
        );
      }
      expect(
        await createService().fetchAndParse('https://example.com/hop-0'),
      ).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(6);
    });

    it('does not retry when undici.fetch fails with a wrapped SsrfBlockedError', async () => {
      const fetchSpy = jest.spyOn(undici, 'fetch').mockRejectedValue(
        new TypeError('fetch failed', {
          cause: new SsrfBlockedError('rebound to 127.0.0.1'),
        }),
      );

      expect(
        await createService().fetchAndParse('https://rebind.example.com/feed'),
      ).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('real wire-level proxy and direct SSRF integration', () => {
    let certDir: string;
    let validCert: { cert: Buffer; key: Buffer };
    let wrongSanCert: { cert: Buffer; key: Buffer };
    const servers: ClosableServer[] = [];

    beforeAll(() => {
      certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rss-fetcher-tls-'));
      validCert = generateSelfSignedCert(certDir, 'valid', 'feed.example.com');
      wrongSanCert = generateSelfSignedCert(
        certDir,
        'wrong-san',
        'other.example.com',
      );
    });

    afterEach(async () => {
      while (servers.length > 0) {
        await servers.pop()!.close();
      }
    });

    afterAll(() => {
      if (certDir) {
        fs.rmSync(certDir, { recursive: true, force: true });
      }
    });

    it('pins HTTP proxy CONNECT to the validated public IP while preserving Host header', async () => {
      const observedHosts: string[] = [];
      const upstream = await startHttpServer((req, res) => {
        observedHosts.push(req.headers.host ?? '');
        res.writeHead(200, { 'content-type': 'application/rss+xml' });
        res.end(RSS_XML);
      });
      servers.push(upstream);

      const proxy = await startConnectProxy(
        new Map([
          ['93.184.216.34:80', { host: '127.0.0.1', port: upstream.port }],
        ]),
      );
      servers.push(proxy);

      jest
        .spyOn(dns, 'lookup')
        .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);

      const svc = createService(`http://127.0.0.1:${proxy.port}`);
      const feed = await svc.fetchAndParse('http://feed.example.com/feed.xml');

      expect(feed?.title).toBe('Example RSS Feed');
      expect(proxy.connectTargets).toEqual(['93.184.216.34:80']);
      expect(observedHosts).toEqual(['feed.example.com']);
    });

    it('pins HTTPS proxy CONNECT to the validated public IP with SNI and strict certificate verification', async () => {
      const observedSni: string[] = [];
      const validHttps = await startHttpsServer(
        validCert.cert,
        validCert.key,
        (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/rss+xml' });
          res.end(RSS_XML);
        },
        observedSni,
      );
      servers.push(validHttps);

      const wrongSanSni: string[] = [];
      const wrongSanHttps = await startHttpsServer(
        wrongSanCert.cert,
        wrongSanCert.key,
        (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/rss+xml' });
          res.end(RSS_XML);
        },
        wrongSanSni,
      );
      servers.push(wrongSanHttps);

      const routes = new Map([
        ['93.184.216.34:443', { host: '127.0.0.1', port: validHttps.port }],
      ]);
      const proxy = await startConnectProxy(routes);
      servers.push(proxy);

      jest
        .spyOn(dns, 'lookup')
        .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);

      const realCreateProxy = rssSsrfGuard.createSafeProxyDispatcher;

      // 1) Matching SAN + trusted test CA succeeds over IP-pinned CONNECT with SNI
      const spy1 = jest
        .spyOn(rssSsrfGuard, 'createSafeProxyDispatcher')
        .mockImplementationOnce((url) =>
          realCreateProxy(url, { ca: validCert.cert }),
        );
      const validSvc = createService(`http://127.0.0.1:${proxy.port}`);
      spy1.mockRestore();

      const feed = await validSvc.fetchAndParse(
        'https://feed.example.com/feed.xml',
      );
      expect(feed?.title).toBe('Example RSS Feed');
      expect(proxy.connectTargets).toEqual(['93.184.216.34:443']);
      expect(observedSni).toEqual(['feed.example.com']);

      // 2) Mismatched SAN is rejected even when signed by the trusted test CA
      routes.set('93.184.216.34:443', {
        host: '127.0.0.1',
        port: wrongSanHttps.port,
      });
      const spy2 = jest
        .spyOn(rssSsrfGuard, 'createSafeProxyDispatcher')
        .mockImplementationOnce((url) =>
          realCreateProxy(url, { ca: wrongSanCert.cert }),
        );
      const mismatchSvc = createService(`http://127.0.0.1:${proxy.port}`);
      spy2.mockRestore();

      expect(
        await mismatchSvc.fetchAndParse('https://feed.example.com/feed.xml'),
      ).toBeNull();

      // 3) Default system CA rejects an untrusted self-signed certificate
      routes.set('93.184.216.34:443', {
        host: '127.0.0.1',
        port: validHttps.port,
      });
      const defaultCaSvc = createService(`http://127.0.0.1:${proxy.port}`);
      expect(
        await defaultCaSvc.fetchAndParse('https://feed.example.com/feed.xml'),
      ).toBeNull();
    });

    it('blocks DNS rebinding in proxy mode with zero CONNECT calls and no retry', async () => {
      const proxy = await startConnectProxy(new Map());
      servers.push(proxy);

      const lookupSpy = jest
        .spyOn(dns, 'lookup')
        .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }] as any)
        .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }] as any);

      const svc = createService(`http://127.0.0.1:${proxy.port}`);
      const feed = await svc.fetchAndParse('http://rebind.example.com/feed');

      expect(feed).toBeNull();
      expect(proxy.connectTargets).toHaveLength(0);
      expect(lookupSpy).toHaveBeenCalledTimes(2);
    });

    it('blocks a 302 redirect to loopback in proxy mode after one IP-pinned CONNECT', async () => {
      let secretHits = 0;
      const secretServer = await startHttpServer((_req, res) => {
        secretHits += 1;
        res.writeHead(200, { 'content-type': 'application/rss+xml' });
        res.end(RSS_XML);
      });
      servers.push(secretServer);

      const redirectServer = await startHttpServer((_req, res) => {
        res.writeHead(302, {
          location: `http://127.0.0.1:${secretServer.port}/secret.xml`,
        });
        res.end();
      });
      servers.push(redirectServer);

      const proxy = await startConnectProxy(
        new Map([
          [
            '93.184.216.34:80',
            { host: '127.0.0.1', port: redirectServer.port },
          ],
        ]),
      );
      servers.push(proxy);

      jest
        .spyOn(dns, 'lookup')
        .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);

      const svc = createService(`http://127.0.0.1:${proxy.port}`);
      const feed = await svc.fetchAndParse(
        'http://redirect.example.com/start.xml',
      );

      expect(feed).toBeNull();
      expect(proxy.connectTargets).toEqual(['93.184.216.34:80']);
      expect(secretHits).toBe(0);
    });

    it('blocks static loopback and metadata URLs in proxy mode with zero CONNECT calls', async () => {
      let secretHits = 0;
      const secretServer = await startHttpServer((_req, res) => {
        secretHits += 1;
        res.writeHead(200);
        res.end(RSS_XML);
      });
      servers.push(secretServer);

      const proxy = await startConnectProxy(new Map());
      servers.push(proxy);

      const svc = createService(`http://127.0.0.1:${proxy.port}`);
      expect(
        await svc.fetchAndParse(
          `http://127.0.0.1:${secretServer.port}/rss.xml`,
        ),
      ).toBeNull();
      expect(
        await svc.fetchAndParse('http://169.254.169.254/latest/meta-data/'),
      ).toBeNull();
      expect(proxy.connectTargets).toHaveLength(0);
      expect(secretHits).toBe(0);
    });

    it('fails closed on unsupported proxy protocols like socks5', () => {
      expect(() => makeService('socks5://127.0.0.1:1080')).toThrow(
        'Unsupported proxy protocol: socks5:',
      );
    });

    it('blocks DNS rebinding in direct mode on the real socket connect path', async () => {
      let secretHits = 0;
      const secretServer = await startHttpServer((_req, res) => {
        secretHits += 1;
        res.writeHead(200, { 'content-type': 'application/rss+xml' });
        res.end(RSS_XML);
      });
      servers.push(secretServer);

      const lookupSpy = jest
        .spyOn(dns, 'lookup')
        .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }] as any)
        .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }] as any);

      const svc = createService('');
      const feed = await svc.fetchAndParse(
        `http://rebind-direct.example.com:${secretServer.port}/feed.xml`,
      );

      expect(feed).toBeNull();
      expect(secretHits).toBe(0);
      expect(lookupSpy).toHaveBeenCalledTimes(2);
    });
  });
});
