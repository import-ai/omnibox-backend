import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  assertSafeTargetUrl,
  createSafeLookup,
  createSafeProxyDispatcher,
  isSsrfBlockedError,
} from 'omniboxd/rss/rss-ssrf-guard';
import * as Parser from 'rss-parser';
import * as undici from 'undici';

const FETCH_TIMEOUT_MS = 10_000;
const MAX_FEED_SIZE_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const FETCH_HEADERS = {
  accept:
    'application/rss+xml, application/atom+xml, ' +
    'application/xml;q=0.9, text/xml;q=0.9, */*;q=0.8',
};

export type ParsedFeed = Parser.Output<{ [key: string]: unknown }>;
export type ParsedFeedItem = ParsedFeed['items'][number];

@Injectable()
export class RssFeedFetcherService implements OnModuleDestroy {
  // Uses an IP-pinned proxy dispatcher when OB_GLOBAL_PROXY is configured
  // (leaving the proxy's own address unrestricted while sending CONNECT to
  // validated public IPs only) and a safeLookup-backed Agent for direct egress.
  private readonly dispatcher: undici.Dispatcher;
  private readonly closeDispatcher: () => Promise<void>;

  constructor(configService: ConfigService) {
    const proxyUrl = configService.get<string>('OB_GLOBAL_PROXY', '');
    if (proxyUrl) {
      const { dispatcher, close } = createSafeProxyDispatcher(proxyUrl);
      this.dispatcher = dispatcher;
      this.closeDispatcher = close;
    } else {
      const agent = new undici.Agent({
        connect: { lookup: createSafeLookup() },
      });
      this.dispatcher = agent;
      this.closeDispatcher = () => agent.close();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.closeDispatcher().catch(() => undefined);
  }

  // Fetches and parses a feed. Returns the parsed feed, or null on any
  // SSRF/network/HTTP/size/parse failure.
  async fetchAndParse(url: string): Promise<ParsedFeed | null> {
    const response = await this.fetchWithSafeRedirects(url);
    if (!response) {
      return null;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }

    const contentLength = Number(response.headers.get('content-length'));
    if (contentLength > MAX_FEED_SIZE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }

    const body = await this.readCappedText(response);
    if (body === null) {
      return null;
    }

    try {
      return await new Parser().parseString(body);
    } catch {
      return null;
    }
  }

  private async fetchWithSafeRedirects(
    initialUrl: string,
  ): Promise<undici.Response | null> {
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    let currentUrl = initialUrl;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      try {
        await assertSafeTargetUrl(currentUrl);
      } catch {
        return null;
      }

      const response = await this.fetchOnceWithRetry(currentUrl, signal);
      if (!response) {
        return null;
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        if (hop === MAX_REDIRECTS) {
          return null;
        }
        const location = response.headers.get('location');
        if (!location) {
          return null;
        }
        try {
          currentUrl = new URL(location, currentUrl).toString();
        } catch {
          return null;
        }
        continue;
      }

      return response;
    }

    return null;
  }

  private async fetchOnceWithRetry(
    url: string,
    signal: AbortSignal,
  ): Promise<undici.Response | null> {
    for (let attempt = 0; attempt <= 1; attempt += 1) {
      try {
        return await undici.fetch(url, {
          signal,
          redirect: 'manual',
          headers: FETCH_HEADERS,
          dispatcher: this.dispatcher,
        });
      } catch (err) {
        if (isSsrfBlockedError(err) || signal.aborted || attempt === 1) {
          return null;
        }
      }
    }
    return null;
  }

  // Reads the response body as UTF-8 text, aborting once more than
  // MAX_FEED_SIZE_BYTES have been read. The content-length header is easily
  // omitted (chunked responses), so this streaming cap — not the header check —
  // is what actually bounds memory. Returns null when the cap is exceeded or the
  // body can't be read.
  private async readCappedText(
    response: undici.Response,
  ): Promise<string | null> {
    const stream = response.body;
    if (!stream) {
      // No readable stream (unusual for a fetch response); fall back to
      // buffering, still guarded by the post-read length check.
      try {
        const text = await response.text();
        return text.length > MAX_FEED_SIZE_BYTES ? null : text;
      } catch {
        return null;
      }
    }

    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value) {
          continue;
        }
        total += value.byteLength;
        if (total > MAX_FEED_SIZE_BYTES) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    } catch {
      return null;
    }

    return Buffer.concat(chunks).toString('utf-8');
  }
}
