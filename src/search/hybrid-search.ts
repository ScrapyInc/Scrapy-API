import { LOCAL_CATALOG_ADAPTER, type SourceBinding } from '../contracts/markets.ts';
import { readRankedKeywordLists, type CatalogScope, type VectorCatalogReader } from '../db/catalog.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';
import { fuseRankedLists, selectRerankRows, type CandidateRow } from './fusion.ts';
import { readLiveCandidates, type LiveSearchAdapter } from './live-search.ts';
import { searchPhrases, type SearchQuery, type StoredProduct } from './rank.ts';
import { buildRerankPassage, rerankProducts, type Reranker } from './rerank.ts';
import { toSearchResult, type SearchResult } from './row-result.ts';
import type { VectorHit } from './semantic-search.ts';
import {
  attachSearchErrorTrace,
  buildTraceFinalResults,
  emptyStageOutputs,
  emptyStageTimings,
  readNullableString,
  type HybridSearchTrace,
  type SearchTraceErrorStage,
  type TraceKeywordHit,
  type TraceVectorResolvedHit,
} from './trace-types.ts';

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

export interface SearchOutcome {
  items: SearchResult[];
  candidatesScored: number;
  trace?: HybridSearchTrace;
}

export function createHybridSearch(options: HybridOptions) {
  return async (
    query: SearchQuery,
    country: CatalogScope['country'],
    sources: readonly SourceBinding[],
  ): Promise<SearchOutcome> => {
    const timingsMs = emptyStageTimings();
    const stageOutputs = emptyStageOutputs();
    let candidatesScored = 0;
    let shortlistCount = 0;

    const attachError = (error: unknown, errorStage: SearchTraceErrorStage): Error => {
      const target = error instanceof Error ? error : unavailable();
      attachSearchErrorTrace(target, {
        errorStage,
        errorCode: readErrorCode(target),
        timingsMs: { ...timingsMs },
        stageOutputs,
        candidatesScored,
        shortlistCount,
      });
      return target;
    };

    const chainIds = new Set<string>();
    const liveSources = [];
    for (const source of sources) {
      if (!source.enabled || source.country !== country) continue;
      if (source.kind === 'local' && source.adapterId === LOCAL_CATALOG_ADAPTER) {
        for (const chainId of source.chainIds) chainIds.add(chainId);
        continue;
      }
      const adapter = options.liveAdapters?.get(source.adapterId);
      if (source.kind !== 'live' || !adapter) {
        const errorStage: SearchTraceErrorStage = source.kind === 'live'
          ? `live:${source.adapterId}`
          : 'unknown';
        throw attachError(unavailable(), errorStage);
      }
      liveSources.push({ id: source.adapterId, adapter });
    }
    liveSources.sort((a, b) => a.id.localeCompare(b.id));

    const scope = { country, chainIds: [...chainIds] };
    const vectorLists = new Map<string, VectorHit[]>();
    const searchVectors = options.searchVectors;
    if (searchVectors && chainIds.size > 0) {
      const phrases = query.queryType === 'name' ? searchPhrases(query) : [];
      for (const phrase of phrases) {
        const stageStart = performance.now();
        let hits: VectorHit[];
        try {
          hits = await upstream('semantic', scope, () => searchVectors(phrase, scope.country));
          timingsMs.semanticMs += elapsedMs(stageStart);
        } catch (error) {
          timingsMs.semanticMs += elapsedMs(stageStart);
          throw attachError(error, 'semantic');
        }
        vectorLists.set(phrase, hits);
        for (const [index, hit] of hits.entries()) {
          stageOutputs.vectorRawHits.push({
            phrase,
            rank: index + 1,
            documentId: hit.documentId,
            similarity: hit.similarity,
          });
        }
      }
    }

    let localLists: CandidateRow[][] = [];
    if (chainIds.size > 0) {
      const localStart = performance.now();
      try {
        localLists = await options.catalog.withSnapshot(async (reader) => {
          if (query.queryType === 'sku') {
            const rows = await reader.findBySku(query.q, scope);
            return [rows.map(localRow)];
          }
          const keywordHits: TraceKeywordHit[] = [];
          const vectorResolved: TraceVectorResolvedHit[] = [];
          stageOutputs.keywordHits = keywordHits;
          stageOutputs.vectorResolved = vectorResolved;
          const lists: CandidateRow[][] = [];
          for (const { phrase, hits } of await readRankedKeywordLists(reader, query, scope)) {
            lists.push(hits.map(({ product }) => localRow(product)));
            for (const [index, { product }] of hits.entries()) {
              keywordHits.push({
                phrase,
                rank: index + 1,
                chainId: product.chainId,
                sku: product.itemCode,
                itemName: product.itemName,
              });
            }
            const ids = vectorLists.get(phrase)?.map(({ documentId }) => documentId);
            if (ids?.length) {
              const resolved = await reader.findByDocumentIds(ids, scope);
              lists.push(resolved.map(localRow));
              for (const [index, product] of resolved.entries()) {
                vectorResolved.push({
                  phrase,
                  rank: index + 1,
                  chainId: product.chainId,
                  sku: product.itemCode,
                  itemName: product.itemName,
                });
              }
            }
          }
          return lists;
        });
        timingsMs.localDbMs = elapsedMs(localStart);
      } catch (error) {
        timingsMs.localDbMs = elapsedMs(localStart);
        throw attachError(error, 'local_db');
      }
    }

    const lists = localLists;
    const phrases = query.queryType === 'sku' ? [query.q] : searchPhrases(query);
    for (const [sourceIndex, { id, adapter }] of liveSources.entries()) {
      for (const q of phrases) {
        const liveStart = performance.now();
        let rows: CandidateRow[];
        try {
          rows = await upstream(id, scope, () =>
            readLiveCandidates(adapter, id, sourceIndex + 1, { queryType: query.queryType, q }, country),
          );
          timingsMs.liveMs += elapsedMs(liveStart);
        } catch (error) {
          timingsMs.liveMs += elapsedMs(liveStart);
          candidatesScored = lists.reduce((sum, list) => sum + list.length, 0);
          throw attachError(error, `live:${id}`);
        }
        lists.push(rows);
        for (const [index, row] of rows.entries()) {
          stageOutputs.liveHits.push({
            sourceId: id,
            phrase: q,
            rank: index + 1,
            chainId: row.chainId,
            sku: row.retailerSku ?? readNullableString(row.data.itemCode),
            itemName: readNullableString(row.data.itemName),
          });
        }
      }
    }

    candidatesScored = lists.reduce((sum, list) => sum + list.length, 0);
    if (query.queryType === 'sku') {
      const items = exactSkuResults(lists, query.q);
      stageOutputs.finalResults = buildTraceFinalResults(items);
      return { items, candidatesScored, trace: { timingsMs, stageOutputs, shortlistCount: 0 } };
    }

    const fusionStart = performance.now();
    const fused = fuseRankedLists(lists, options.chainCap);
    const shortlist = selectRerankRows(fused, options.rerankCap);
    timingsMs.fusionMs = elapsedMs(fusionStart);
    shortlistCount = shortlist.length;
    stageOutputs.fusedResults = fused.map((group, index) => {
      const primary = group.rows[0];
      const sku = primary ? (primary.retailerSku ?? readNullableString(primary.data.itemCode)) : null;
      return {
        rank: index + 1,
        productKey: group.key,
        chainId: group.chainId,
        sku,
        rrfScore: group.score,
      };
    });
    stageOutputs.rerankShortlist = shortlist.map((entry, index) => ({
      preRank: index + 1,
      productKey: entry.productKey,
      chainId: entry.row.chainId,
      sku: entry.row.retailerSku ?? readNullableString(entry.row.data.itemCode),
      passage: buildRerankPassage(entry.row.data),
    }));

    const rerankStart = performance.now();
    let items: SearchResult[];
    try {
      items = await upstream('rerank', scope, () => rerankProducts(shortlist, query, options.rerank));
      timingsMs.rerankMs = shortlist.length === 0 ? 0 : elapsedMs(rerankStart);
    } catch (error) {
      timingsMs.rerankMs = elapsedMs(rerankStart);
      throw attachError(error, 'rerank');
    }

    const finalItems = items.slice(0, options.resultLimit);
    stageOutputs.finalResults = buildTraceFinalResults(finalItems);
    return { items: finalItems, candidatesScored, trace: { timingsMs, stageOutputs, shortlistCount } };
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

function readErrorCode(error: unknown): string {
  if (error instanceof HttpError) return error.code;
  return 'UNAVAILABLE';
}

function elapsedMs(started: number): number {
  return Math.max(0, Math.round(performance.now() - started));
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
