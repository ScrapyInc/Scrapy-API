import type { FastifyInstance } from 'fastify';

import { LOCAL_CATALOG_ADAPTER, type MarketRegistry } from '../contracts/markets.ts';
import { readSearch, runSearch, type CatalogScope, type CatalogStore } from '../db/catalog.ts';
import { HttpError } from '../http/errors.ts';
import type { ApiKeyMiddleware } from '../http/api-key-middleware.ts';
import type { RateLimiter } from '../http/rate-limit.ts';
import { parseBatch, parseLimitPerChain, parseSearchCountry, parseSearchQuery, rejectUnknownQueryKeys } from '../http/search-input.ts';
import type { Logger } from '../logger/types.ts';
import { createMeteringMiddleware, type MeteringDeps } from '../http/metering-middleware.ts';
import { createMeteringPostHandler } from '../http/metering-post-handler.ts';

export interface ScopedSearchOptions {
  markets: MarketRegistry;
  chainShortlistCap: number;
}

export function registerSearch(
  app: FastifyInstance,
  store: CatalogStore,
  logger: Logger,
  options: { rateLimit: RateLimiter; auth?: ApiKeyMiddleware; metering?: MeteringDeps; scopedSearch?: ScopedSearchOptions },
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
  const { scopedSearch } = options;

  app.get('/v1/search', gatedHooks, async (request) => {
    take(options.rateLimit, 'search');
    const query = request.query as Record<string, unknown>;
    rejectUnknownQueryKeys(query, scopedSearch
      ? ['country', 'queryType', 'q', 'alternativeQuery']
      : ['queryType', 'q', 'limitPerChain']);
    const country = scopedSearch ? parseSearchCountry(query.country, scopedSearch.markets) : undefined;
    const parsed = parseSearchQuery({ queryType: query.queryType, q: query.q, alternativeQuery: query.alternativeQuery });
    const limitPerChain = scopedSearch?.chainShortlistCap ?? parseLimitPerChain(query.limitPerChain);
    const scope = catalogScope(country, scopedSearch?.markets);
    request.observation.queryType = parsed.queryType;
    const started = Date.now();
    const result = await guardDatabase(() => runSearch(store, parsed, limitPerChain, scope));
    request.observation.resultCount = result.items.length;
    logger.info('search', {
      requestId: request.id,
      queryType: parsed.queryType,
      ...(scope ? { country: scope.country } : {}),
      resultCount: result.items.length,
      candidatesScored: result.candidatesScored,
      databaseMs: Date.now() - started,
    });
    return result.items;
  });

  app.post('/v1/search/batch', gatedHooks, async (request) => {
    take(options.rateLimit, 'search');
    const query = request.query as Record<string, unknown>;
    rejectUnknownQueryKeys(query, scopedSearch ? ['country'] : ['limitPerChain']);
    const country = scopedSearch ? parseSearchCountry(query.country, scopedSearch.markets) : undefined;
    const limitPerChain = scopedSearch?.chainShortlistCap ?? parseLimitPerChain(query.limitPerChain);
    const queries = parseBatch(request.body, Boolean(scopedSearch));
    const scope = catalogScope(country, scopedSearch?.markets);
    request.observation.queryType = 'batch';
    const started = Date.now();
    const results = await guardDatabase(() => store.withSnapshot(async (reader) => {
      const rows = [];
      for (const entry of queries) {
        rows.push({ id: entry.id, ...await readSearch(reader, entry, limitPerChain, scope) });
      }
      return rows;
    }));
    request.observation.resultCount = results.reduce((sum, row) => sum + row.items.length, 0);
    logger.info('search', {
      requestId: request.id,
      queryType: 'batch',
      ...(scope ? { country: scope.country } : {}),
      resultCount: request.observation.resultCount,
      candidatesScored: results.reduce((sum, row) => sum + row.candidatesScored, 0),
      databaseMs: Date.now() - started,
    });
    return { results: results.map(({ id, items }) => ({ id, items })) };
  });
}

function catalogScope(country: CatalogScope['country'] | undefined, markets: MarketRegistry | undefined): CatalogScope | undefined {
  if (!country) return undefined;

  const chainIds = new Set<string>();
  for (const source of markets?.sourcesFor(country) ?? []) {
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
