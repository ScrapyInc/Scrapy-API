import { LOCAL_CATALOG_ADAPTER, type SourceBinding } from '../contracts/markets.ts';
import { readRankedKeywordLists, type CatalogScope, type VectorCatalogReader } from '../db/catalog.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';
import { fuseRankedLists, selectRerankRows, type CandidateRow } from './fusion.ts';
import { readLiveCandidates, type LiveSearchAdapter } from './live-search.ts';
import { searchPhrases, type SearchQuery, type StoredProduct } from './rank.ts';
import { rerankProducts, type Reranker } from './rerank.ts';
import { toSearchResult, type SearchResult } from './row-result.ts';
import type { VectorHit } from './semantic-search.ts';

interface HybridOptions {
  catalog: { withSnapshot<T>(fn: (reader: VectorCatalogReader) => Promise<T>): Promise<T> };
  logger: Logger;
  chainCap: number;
  rerankCap: number;
  resultLimit: number;
  searchVectors?: (phrase: string, country: CatalogScope['country']) => Promise<VectorHit[]>;
  liveAdapters?: ReadonlyMap<string, LiveSearchAdapter>;
  rerank: Reranker;
}

interface SearchOutcome {
  items: SearchResult[];
  candidatesScored: number;
}

export function createHybridSearch(options: HybridOptions) {
  return async (
    queries: readonly SearchQuery[],
    country: CatalogScope['country'],
    sources: readonly SourceBinding[],
  ): Promise<SearchOutcome[]> => {
    const chainIds = new Set<string>();
    const liveSources = [];
    for (const source of sources) {
      if (!source.enabled || source.country !== country) continue;
      if (source.kind === 'local' && source.adapterId === LOCAL_CATALOG_ADAPTER) {
        for (const chainId of source.chainIds) chainIds.add(chainId);
        continue;
      }
      const adapter = options.liveAdapters?.get(source.adapterId);
      if (source.kind !== 'live' || !adapter) throw unavailable();
      liveSources.push({ id: source.adapterId, adapter });
    }
    liveSources.sort((a, b) => a.id.localeCompare(b.id));

    const scope = { country, chainIds: [...chainIds] };
    const vectorLists = new Map<string, VectorHit[]>();
    const searchVectors = options.searchVectors;
    if (searchVectors && chainIds.size > 0) {
      const phrases = new Set(queries.filter(({ queryType }) => queryType === 'name').flatMap(searchPhrases));
      for (const phrase of phrases) {
        const hits = await upstream('semantic', scope, () => searchVectors(phrase, scope.country));
        vectorLists.set(phrase, hits);
      }
    }

    const localLists = chainIds.size > 0 ? await options.catalog.withSnapshot(async (reader) => {
      const entries: CandidateRow[][][] = [];
      for (const query of queries) {
        if (query.queryType === 'sku') {
          const rows = await reader.findBySku(query.q, scope);
          entries.push([rows.map(localRow)]);
          continue;
        }
        const lists: CandidateRow[][] = [];
        for (const { phrase, hits } of await readRankedKeywordLists(reader, query, scope)) {
          lists.push(hits.map(({ product }) => localRow(product)));
          const ids = vectorLists.get(phrase)?.map(({ documentId }) => documentId);
          if (ids?.length) lists.push((await reader.findByDocumentIds(ids, scope)).map(localRow));
        }
        entries.push(lists);
      }
      return entries;
    }) : [];

    const results: SearchOutcome[] = [];
    const liveLists = new Map<string, CandidateRow[]>();
    for (const [index, query] of queries.entries()) {
      const lists = localLists[index] ?? [];
      const phrases = query.queryType === 'sku' ? [query.q] : searchPhrases(query);
      for (const [sourceIndex, { id, adapter }] of liveSources.entries()) {
        for (const q of phrases) {
          const cacheKey = JSON.stringify([id, query.queryType, q]);
          let rows = liveLists.get(cacheKey);
          if (!rows) {
            rows = await upstream(id, scope, () =>
              readLiveCandidates(adapter, id, sourceIndex + 1, { queryType: query.queryType, q }, country));
            liveLists.set(cacheKey, rows);
          }
          lists.push(rows);
        }
      }
      const candidatesScored = lists.reduce((sum, list) => sum + list.length, 0);
      if (query.queryType === 'sku') {
        results.push({ items: exactSkuResults(lists, query.q), candidatesScored });
        continue;
      }
      const fused = fuseRankedLists(lists, options.chainCap);
      const shortlist = selectRerankRows(fused, options.rerankCap);
      const items = await upstream('rerank', scope, () => rerankProducts(shortlist, query, options.rerank));
      results.push({ items: items.slice(0, options.resultLimit), candidatesScored });
    }
    return results;
  };

  async function upstream<T extends readonly unknown[]>(
    stage: string,
    scope: CatalogScope,
    run: () => Promise<T>,
  ): Promise<T> {
    const started = Date.now();
    try {
      const result = await run();
      options.logger.debug('search stage complete', {
        stage, country: scope.country, durationMs: Date.now() - started, resultCount: result.length,
      });
      return result;
    } catch {
      options.logger.warn('search stage failed', { stage, country: scope.country, durationMs: Date.now() - started });
      throw unavailable();
    }
  }
}

export type HybridSearch = ReturnType<typeof createHybridSearch>;

function unavailable(): HttpError {
  return new HttpError(503, 'UNAVAILABLE', 'Search source unavailable', undefined, 5);
}

function exactSkuResults(lists: readonly CandidateRow[][], sku: string): SearchResult[] {
  const byChain = new Map<string, CandidateRow>();
  for (const row of lists.flat()) {
    if (row.retailerSku === sku && !byChain.has(row.chainId)) byChain.set(row.chainId, row);
  }
  return [...byChain.values()]
    .sort((a, b) => a.chainId.localeCompare(b.chainId))
    .map(({ data }) => toSearchResult(data, 10000));
}

function localRow(product: StoredProduct): CandidateRow {
  return {
    chainId: product.chainId, sourceId: LOCAL_CATALOG_ADAPTER, rowId: product.itemCode,
    sourcePriority: 0, retailerSku: product.itemCode, data: product,
  };
}
