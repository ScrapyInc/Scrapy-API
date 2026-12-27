import { Redis } from 'ioredis';

export type RedisInstance = Redis;

export function createRedisClient(redisUrl: string): RedisInstance {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 3,
    retryStrategy(times: number) {
      if (times > 3) {
        return null;
      }
      return Math.min(times * 100, 3000);
    },
    lazyConnect: true,
  });

  client.on('error', (error: Error) => {
    console.error('Redis connection error:', error);
  });

  return client;
}

export function createSearchCacheRedisClient(redisUrl: string): RedisInstance {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    retryStrategy(times: number) {
      return Math.min(times * 100, 3000);
    },
    enableOfflineQueue: false,
    lazyConnect: true,
  });

  client.on('error', (error: Error) => {
    console.error('Redis search cache connection error:', error);
  });

  return client;
}

export async function validateRedisConnection(client: {
  ping(): Promise<string>;
}): Promise<boolean> {
  try {
    const result: string = await client.ping();
    return result === 'PONG';
  } catch {
    return false;
  }
}
