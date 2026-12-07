import { LOCAL_CATALOG_ADAPTER } from '../contracts/markets.ts';
import { readRankedKeywordLists, readSearch, type CatalogScope, type VectorCatalogReader } from '../db/catalog.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';
import { fuseRankedLists, selectRerankRows, type CandidateRow } from './fusion.ts';
import { searchPhrases, type SearchQuery, type StoredProduct } from './rank.ts';
import { rerankProducts, type Reranker } from './rerank.ts';
import type { SearchResult } from './row-result.ts';
import type { VectorHit } from './semantic-search.ts';

interface HybridOptions {
  catalog: { withSnapshot<T>(fn: (reader: VectorCatalogReader) => Promise<T>): Promise<T> };
  logger: Logger;
  chainCap: number;
  rerankCap: number;
  searchVectors?: (phrase: string, country: CatalogScope['country']) => Promise<VectorHit[]>;
  rerank: Reranker;
}

interface SearchOutcome {
  items: SearchResult[];
  candidatesScored: number;
}

export function createHybridSearch(options: HybridOptions) {
  return async (queries: readonly SearchQuery[], scope: CatalogScope): Promise<SearchOutcome[]> => {
    const vectorLists = new Map<string, VectorHit[]>();
    const searchVectors = options.searchVectors;
    if (searchVectors) {
      const phrases = new Set(queries.filter(({ queryType }) => queryType === 'name').flatMap(searchPhrases));
      for (const phrase of phrases) {
        const hits = await upstream('semantic', scope, () => searchVectors(phrase, scope.country));
        vectorLists.set(phrase, hits);
      }
    }

    const retrieved = await options.catalog.withSnapshot(async (reader) => {
      const entries = [];
      for (const query of queries) {
        if (query.queryType === 'sku') {
          entries.push({ direct: await readSearch(reader, query, options.chainCap, scope) });
          continue;
        }
        const lists: CandidateRow[][] = [];
        for (const { phrase, hits } of await readRankedKeywordLists(reader, query, scope)) {
          lists.push(hits.map(({ product }) => localRow(product)));
          const ids = vectorLists.get(phrase)?.map(({ documentId }) => documentId);
          if (ids?.length) lists.push((await reader.findByDocumentIds(ids, scope)).map(localRow));
        }
        entries.push({ query, lists });
      }
      return entries;
    });

    const results: SearchOutcome[] = [];
    for (const entry of retrieved) {
      if (entry.direct) {
        results.push(entry.direct);
        continue;
      }
      const fused = fuseRankedLists(entry.lists, options.chainCap);
      const shortlist = selectRerankRows(fused, options.rerankCap);
      const items = await upstream('rerank', scope, () => rerankProducts(shortlist, entry.query, options.rerank));
      results.push({ items, candidatesScored: entry.lists.reduce((sum, list) => sum + list.length, 0) });
    }
    return results;
  };

  async function upstream<T>(stage: string, scope: CatalogScope, run: () => Promise<T>): Promise<T> {
    const started = Date.now();
    try {
      const result = await run();
      options.logger.debug('search stage complete', { stage, country: scope.country, durationMs: Date.now() - started });
      return result;
    } catch {
      options.logger.warn('search stage failed', { stage, country: scope.country, durationMs: Date.now() - started });
      throw new HttpError(503, 'UNAVAILABLE', 'Search source unavailable', undefined, 5);
    }
  }
}

export type HybridSearch = ReturnType<typeof createHybridSearch>;

function localRow(product: StoredProduct): CandidateRow {
  return {
    chainId: product.chainId, sourceId: LOCAL_CATALOG_ADAPTER, rowId: product.itemCode,
    sourcePriority: 0, retailerSku: product.itemCode, data: product,
  };
}
