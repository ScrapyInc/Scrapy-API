import { z } from 'zod';

import { decodeWithSchema, parseJsonUnknown } from '../contracts/decode.ts';
import type { SearchResult } from './row-result.ts';

export const SEARCH_CACHE_TTL_SECONDS = 3600;
export const SEARCH_CACHE_TIMEOUT_MS = 25;

export interface SearchCacheRedis {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    expiryMode: 'EX',
    ttlSeconds: number,
    setMode: 'NX',
  ): Promise<'OK' | null>;
}

export type SearchCacheRead =
  | { kind: 'hit'; items: SearchResult[] }
  | { kind: 'miss' }
  | { kind: 'bypass' };

export interface SearchResultCache {
  read(key: string): Promise<SearchCacheRead>;
  write(key: string, items: SearchResult[]): Promise<boolean>;
}

const SearchResultSchema = z.looseObject({
  score: z.number(),
});
const CachedSearchResultsSchema = z.array(SearchResultSchema);

export function createSearchResultCache(
  redis: SearchCacheRedis,
  options: { timeoutMs?: number; ttlSeconds?: number } = {},
): SearchResultCache {
  const timeoutMs = options.timeoutMs ?? SEARCH_CACHE_TIMEOUT_MS;
  const ttlSeconds = options.ttlSeconds ?? SEARCH_CACHE_TTL_SECONDS;

  return {
    async read(key) {
      try {
        const raw = await withTimeout(redis.get(key), timeoutMs);
        if (raw === null) return { kind: 'miss' };
        const parsed = parseJsonUnknown(raw);
        if (!parsed.ok) return { kind: 'bypass' };
        const decoded = decodeWithSchema(
          CachedSearchResultsSchema,
          parsed.value,
        );
        if (decoded === undefined) return { kind: 'bypass' };
        return { kind: 'hit', items: decoded };
      } catch {
        return { kind: 'bypass' };
      }
    },
    async write(key, items) {
      try {
        await withTimeout(
          redis.set(key, JSON.stringify(items), 'EX', ttlSeconds, 'NX'),
          timeoutMs,
        );
        return true;
      } catch {
        return false;
      }
    },
  };
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Search cache operation timed out'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
