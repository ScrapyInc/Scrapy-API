import type { FastifyInstance } from 'fastify';

import { LOCAL_CATALOG_ADAPTER, type MarketRegistry } from '../contracts/markets.ts';
import { readSearch, runSearch, type CatalogScope, type CatalogStore } from '../db/catalog.ts';
import { HttpError } from '../http/errors.ts';
import type { ApiKeyMiddleware } from '../http/api-key-middleware.ts';
import type { RateLimiter } from '../http/rate-limit.ts';
import { parseBatch, parseSearchCountry, parseSearchQuery, rejectUnknownQueryKeys } from '../http/search-input.ts';
import type { Logger } from '../logger/types.ts';
import { createMeteringMiddleware, type MeteringDeps } from '../http/metering-middleware.ts';
import { createMeteringPostHandler } from '../http/metering-post-handler.ts';
import type { HybridSearch } from '../search/hybrid-search.ts';

export interface SearchConfig {
  markets: MarketRegistry;
  chainShortlistCap: number;
  hybridSearch?: HybridSearch;
}

export function registerSearch(
  app: FastifyInstance,
  store: CatalogStore,
  logger: Logger,
  options: { rateLimit: RateLimiter; auth?: ApiKeyMiddleware; metering?: MeteringDeps; searchConfig: SearchConfig },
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
  const { markets, chainShortlistCap, hybridSearch } = options.searchConfig;

  app.get('/v1/search', gatedHooks, async (request) => {
    take(options.rateLimit, 'search');
    const query = request.query as Record<string, unknown>;
    rejectUnknownQueryKeys(query, ['country', 'queryType', 'q', 'alternativeQuery']);
    const country = parseSearchCountry(query.country, markets);
    const parsed = parseSearchQuery({ queryType: query.queryType, q: query.q, alternativeQuery: query.alternativeQuery });
    request.observation.queryType = parsed.queryType;
    const started = Date.now();
    const result = hybridSearch
      ? (await guardDatabase(() => hybridSearch([parsed], country, markets.sourcesFor(country))))[0]!
      : await guardDatabase(() => runSearch(store, parsed, chainShortlistCap, catalogScope(country, markets)));
    request.observation.resultCount = result.items.length;
    logger.info('search', {
      requestId: request.id,
      queryType: parsed.queryType,
      country,
      resultCount: result.items.length,
      candidatesScored: result.candidatesScored,
      [hybridSearch ? 'searchMs' : 'databaseMs']: Date.now() - started,
    });
    return result.items;
  });

  app.post('/v1/search/batch', gatedHooks, async (request) => {
    take(options.rateLimit, 'search');
    const query = request.query as Record<string, unknown>;
    rejectUnknownQueryKeys(query, ['country']);
    const country = parseSearchCountry(query.country, markets);
    const queries = parseBatch(request.body);
    request.observation.queryType = 'batch';
    const started = Date.now();
    const results = await guardDatabase(() => {
      if (hybridSearch) return hybridSearch(queries, country, markets.sourcesFor(country));
      const scope = catalogScope(country, markets);
      return store.withSnapshot(async (reader) => {
        const rows = [];
        for (const entry of queries) {
          rows.push(await readSearch(reader, entry, chainShortlistCap, scope));
        }
        return rows;
      });
    });
    request.observation.resultCount = results.reduce((sum, row) => sum + row.items.length, 0);
    logger.info('search', {
      requestId: request.id,
      queryType: 'batch',
      country,
      resultCount: request.observation.resultCount,
      candidatesScored: results.reduce((sum, row) => sum + row.candidatesScored, 0),
      [hybridSearch ? 'searchMs' : 'databaseMs']: Date.now() - started,
    });
    return { results: results.map(({ items }, index) => ({ id: queries[index]!.id, items })) };
  });
}

function catalogScope(country: CatalogScope['country'], markets: MarketRegistry): CatalogScope {
  const chainIds = new Set<string>();
  for (const source of markets.sourcesFor(country)) {
    if (source.kind !== 'local' || source.adapterId !== LOCAL_CATALOG_ADAPTER) {
      throw new HttpError(503, 'UNAVAILABLE', 'Search source unavailable', undefined, 5);
    }
    for (const chainId of source.chainIds) chainIds.add(chainId);
  }
  return { country, chainIds: [...chainIds] };
}

async function guardDatabase<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, 'UNAVAILABLE', 'Database unavailable', undefined, 5);
  }
}

function take(rateLimit: RateLimiter, bucket: 'search'): void {
  const decision = rateLimit.take(bucket);
  if (!decision.allowed) {
    throw new HttpError(429, 'RATE_LIMITED', 'Rate limit exceeded', undefined, decision.retryAfterSeconds);
  }
}
