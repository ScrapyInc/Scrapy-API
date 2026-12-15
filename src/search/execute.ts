import type { FastifyRequest } from 'fastify';

import { LOCAL_CATALOG_ADAPTER, type MarketRegistry } from '../contracts/markets.ts';
import { runSearch, type CatalogScope, type CatalogStore } from '../db/catalog.ts';
import { HttpError } from '../http/errors.ts';
import { parseSearchCountry, parseSearchQuery, rejectUnknownQueryKeys } from '../http/search-input.ts';
import type { Logger } from '../logger/types.ts';
import type { HybridSearch } from './hybrid-search.ts';

export interface SearchConfig {
  markets: MarketRegistry;
  chainShortlistCap: number;
  hybridSearch?: HybridSearch;
}

export function parseSearchRequest(input: unknown, markets: MarketRegistry) {
  const query = input as Record<string, unknown>;
  rejectUnknownQueryKeys(query, ['country', 'queryType', 'q', 'alternativeQuery']);
  const country = parseSearchCountry(query.country, markets);
  const parsed = parseSearchQuery({
    queryType: query.queryType,
    q: query.q,
    alternativeQuery: query.alternativeQuery,
  });
  return { country, parsed };
}

export function createSearchRunner(
  store: CatalogStore,
  { markets, chainShortlistCap, hybridSearch }: SearchConfig,
  logger: Logger,
  event: 'search' | 'playground_search',
) {
  return async (request: FastifyRequest, { country, parsed }: ReturnType<typeof parseSearchRequest>) => {
    request.observation.queryType = parsed.queryType;
    const started = Date.now();
    const result = hybridSearch
      ? await guardDatabase(() => hybridSearch(parsed, country, markets.sourcesFor(country)))
      : await guardDatabase(() => runSearch(store, parsed, chainShortlistCap, catalogScope(country, markets)));
    request.observation.resultCount = result.items.length;
    logger.info(event, {
      requestId: request.id,
      queryType: parsed.queryType,
      country,
      resultCount: result.items.length,
      candidatesScored: result.candidatesScored,
      [hybridSearch ? 'searchMs' : 'databaseMs']: Date.now() - started,
    });
    return result.items;
  };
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
