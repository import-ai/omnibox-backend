import KeyvRedis from '@keyv/redis';
import { ConfigService } from '@nestjs/config';
import { createCache } from 'cache-manager';
import { Keyv } from 'keyv';
import { GenericContainer, StartedTestContainer } from 'testcontainers';

import { AtomicMemoryCache, CacheService } from './cache.service';

const config = new ConfigService({ ENV: 'cache-consume-test' });
const createService = (store: Keyv) =>
  new CacheService(createCache({ stores: [store] }), config);

async function verifyConsumption(first: CacheService, second = first) {
  await first.set('/codes', 'code', { userId: 'test' }, 60_000);
  expect(await second.get('/codes', 'code')).toEqual({ userId: 'test' });
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      (index % 2 ? first : second).consume('/codes', 'code'),
    ),
  );
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(await second.consume('/codes', 'code')).toBe(false);
  await first.set('/codes', 'expired', 'value', 10);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(await second.consume('/codes', 'expired')).toBe(false);
}

async function verifyClaims(first: CacheService, second = first) {
  const expiresAt = Date.now() + 60_000;
  const contenders = ['first', 'second', 'third'];
  const results = await Promise.all(
    contenders.map((owner, index) =>
      (index % 2 ? first : second).claim('/state', 'shared', owner, expiresAt),
    ),
  );
  expect(results.filter(Boolean)).toHaveLength(1);
  const winner = contenders[results.indexOf(true)];
  expect(await second.claim('/state', 'shared', winner, expiresAt)).toBe(true);
  expect(await second.claim('/state', 'shared', 'other', expiresAt)).toBe(
    false,
  );
  expect(await first.claim('/state', 'expired', winner, Date.now() - 1)).toBe(
    false,
  );
}

it('atomically assigns an owner to a memory entry', async () => {
  await verifyClaims(
    createService(new Keyv({ store: new AtomicMemoryCache() })),
  );
});

it('atomically consumes memory entries and rejects failed deletions', async () => {
  const store = new Keyv({ store: new AtomicMemoryCache() });
  const service = createService(store);
  await verifyConsumption(service);
  jest.spyOn(store, 'delete').mockRejectedValueOnce(new Error('Unavailable'));
  await expect(service.consume('/codes', 'code')).rejects.toThrow(
    'Unavailable',
  );
});

describe('shared Redis consumption', () => {
  let container: StartedTestContainer;
  const stores: Keyv[] = [];
  beforeAll(async () => {
    container = await new GenericContainer('redis:7-alpine')
      .withExposedPorts(6379)
      .start();
    const url = `redis://${container.getHost()}:${container.getMappedPort(6379)}`;
    stores.push(
      new Keyv({ store: new KeyvRedis(url) }),
      new Keyv({ store: new KeyvRedis(url) }),
    );
  });
  afterAll(async () => {
    await Promise.all(stores.map((store) => store.disconnect()));
    await container?.stop();
  });
  it('allows only one winner across independent Redis connections', async () => {
    await verifyConsumption(createService(stores[0]), createService(stores[1]));
  });
  it('keeps the first claim across Redis connections and permits same-owner retries', async () => {
    await verifyClaims(createService(stores[0]), createService(stores[1]));
  });
});
