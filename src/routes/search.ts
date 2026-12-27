import type { FastifyInstance } from 'fastify';

import type { CatalogStore } from '../db/catalog.ts';
import type { ApiKeyMiddleware } from '../http/api-key-middleware.ts';
import { HttpError } from '../http/errors.ts';
import {
  createMeteringMiddleware,
  type MeteringDeps,
} from '../http/metering-middleware.ts';
import { createMeteringPostHandler } from '../http/metering-post-handler.ts';
import type { RateLimiter } from '../http/rate-limit.ts';
import type { Logger } from '../logger/types.ts';
import {
  canonicalizeSearchQuery,
  searchCacheKey,
} from '../search/cache-key.ts';
import {
  createSearchExecutor,
  parseSearchRequest,
  type SearchConfig,
} from '../search/execute.ts';
import {
  createSearchResultCache,
  type SearchCacheRedis,
} from '../search/result-cache.ts';

export type { SearchConfig } from '../search/execute.ts';

export function registerSearch(
  app: FastifyInstance,
  store: CatalogStore,
  logger: Logger,
  options: {
    rateLimit: RateLimiter;
    auth?: ApiKeyMiddleware;
    metering?: MeteringDeps;
    searchConfig: SearchConfig;
    cacheSearch: boolean;
    redis?: SearchCacheRedis;
  },
): void {
  const meteringMiddleware = options.metering
    ? createMeteringMiddleware(options.metering)
    : undefined;
  const meteringPostHandler = options.metering
    ? createMeteringPostHandler(options.metering)
    : undefined;
  const preHandler = [
    ...(options.auth ? [options.auth] : []),
    ...(meteringMiddleware ? [meteringMiddleware] : []),
  ];
  const gatedHooks = {
    ...(preHandler.length > 0 ? { preHandler } : {}),
    ...(meteringPostHandler ? { onSend: meteringPostHandler } : {}),
  };
  const search = createSearchExecutor(
    store,
    options.searchConfig,
    logger,
    'search',
  );
  const cache =
    options.cacheSearch && options.redis
      ? createSearchResultCache(options.redis)
      : undefined;

  app.get('/v1/search', gatedHooks, async (request) => {
    take(options.rateLimit, 'search');
    const parsedRequest = parseSearchRequest(
      request.query,
      options.searchConfig.markets,
    );
    if (!cache) {
      const outcome = await search(request, parsedRequest);
      return outcome.items;
    }

    const canonical = {
      country: parsedRequest.country,
      parsed: canonicalizeSearchQuery(parsedRequest.parsed),
    };
    const cacheKey = searchCacheKey(canonical.country, canonical.parsed);
    const cached = await cache.read(cacheKey);
    if (cached.kind === 'hit') {
      request.observation.queryType = canonical.parsed.queryType;
      request.observation.resultCount = cached.items.length;
      request.observation.cacheOutcome = 'hit';
      return cached.items;
    }

    request.observation.cacheOutcome = cached.kind;
    const outcome = await search(request, canonical);
    if (!outcome.rerankFallback) {
      const stored = await cache.write(cacheKey, outcome.items);
      if (!stored) {
        logger.warn('search cache write failed', {
          requestId: request.id,
        });
      }
    }
    return outcome.items;
  });
}

function take(rateLimit: RateLimiter, bucket: 'search'): void {
  const decision = rateLimit.take(bucket);
  if (!decision.allowed) {
    throw new HttpError(
      429,
      'RATE_LIMITED',
      'Rate limit exceeded',
      undefined,
      decision.retryAfterSeconds,
    );
  }
}
