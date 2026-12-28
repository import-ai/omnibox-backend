import * as dns from 'node:dns/promises';

import { ConfigService } from '@nestjs/config';
import { RssFeedFetcherService } from 'omniboxd/rss/rss-feed-fetcher.service';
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

describe('RssFeedFetcherService', () => {
  const services: RssFeedFetcherService[] = [];

  const createService = (proxyUrl = '') => {
    const svc = makeService(proxyUrl);
    services.push(svc);
    return svc;
  };

  beforeEach(() => {
    jest
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    while (services.length > 0) {
      await services.pop()!.onModuleDestroy();
    }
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

    const feed = await createService().fetchAndParse('https://example.com/big');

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
      await createService().fetchAndParse('https://internal.example.com/feed'),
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
          headers: new Headers({ location: 'https://feeds.example.com/final' }),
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

  it('enforces per-hop SSRF validation while routing public targets through OB_GLOBAL_PROXY', async () => {
    const svc = createService('http://127.0.0.1:8888');
    const fetchSpy = jest.spyOn(undici, 'fetch').mockResolvedValueOnce(
      mockResponse(null, {
        ok: false,
        status: 302,
        headers: new Headers({ location: 'http://127.0.0.1:9000/internal' }),
      }),
    );

    expect(
      await svc.fetchAndParse('https://example.com/proxied-redirect'),
    ).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][1]?.dispatcher).toBeInstanceOf(
      undici.ProxyAgent,
    );

    fetchSpy.mockReset();
    fetchSpy.mockResolvedValueOnce(mockResponse(null));
    const feed = await svc.fetchAndParse('https://example.com/proxied-ok');
    expect(feed?.title).toBe('Example RSS Feed');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][1]?.dispatcher).toBeInstanceOf(
      undici.ProxyAgent,
    );
  });
});
