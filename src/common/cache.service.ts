import KeyvRedis from '@keyv/redis';
import { Cache, CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CacheableMemory } from 'cacheable';

export class AtomicMemoryCache extends CacheableMemory {
  override delete(key: string): boolean {
    const existed = this.get(key) !== undefined;
    super.delete(key);
    return existed;
  }
}

@Injectable()
export class CacheService {
  private readonly env: string;

  constructor(
    @Inject(CACHE_MANAGER) private readonly cacheManager: Cache,
    private readonly configService: ConfigService,
  ) {
    this.env = this.configService.get<string>('ENV', 'unknown');
  }

  private getKey(namespace: string, key: string): string {
    return `/${this.env}${namespace}/${key}`;
  }

  async get<T>(namespace: string, key: string): Promise<T | null> {
    return await this.cacheManager.get<T>(this.getKey(namespace, key));
  }

  /**
   * @param namespace
   * @param key
   * @param value
   * @param ttl Expiration time in milliseconds
   */
  async set<T>(
    namespace: string,
    key: string,
    value: T,
    ttl?: number,
  ): Promise<void> {
    await this.cacheManager.set(this.getKey(namespace, key), value, ttl);
  }

  async consume(namespace: string, key: string): Promise<boolean> {
    const stores = this.cacheManager.stores;
    if (stores.length !== 1) {
      throw new Error('Atomic cache consumption requires a single store');
    }
    // cache-manager.del discards the store's actual deletion result.
    return stores[0].delete(this.getKey(namespace, key));
  }

  async claim(
    namespace: string,
    key: string,
    owner: string,
    expiresAt: number,
  ): Promise<boolean> {
    const stores = this.cacheManager.stores;
    if (stores.length !== 1) {
      throw new Error('Atomic cache claims require a single store');
    }
    const store: unknown = stores[0].store;
    // Keep raw claim values separate from the serialized Keyv entries.
    const claimKey = this.getKey('/claims' + namespace, key);
    if (store instanceof AtomicMemoryCache) {
      const ttl = expiresAt - Date.now();
      if (ttl <= 0) return false;
      const current = store.get<string>(claimKey);
      if (current !== undefined) return current === owner;
      store.set(claimKey, owner, ttl);
      return true;
    }
    if (store instanceof KeyvRedis) {
      const client = await store.getClient();
      if (expiresAt <= Date.now()) return false;
      if (await client.set(claimKey, owner, { NX: true, PXAT: expiresAt })) {
        return true;
      }
      return (await client.get(claimKey)) === owner;
    }
    throw new Error('The cache store does not support atomic claims');
  }

  async delete(namespace: string, key: string): Promise<void> {
    await this.cacheManager.del(this.getKey(namespace, key));
  }
}
