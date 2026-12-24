import {
  LOCAL_CATALOG_ADAPTER,
  type SourceBinding,
} from '../contracts/markets.ts';
import {
  type CatalogScope,
  type CatalogSnapshotStore,
  type RankedKeywordList,
  readLocalKeywordPhase,
  resolveLocalVectorPhase,
  type VectorProductList,
} from '../db/catalog.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';
import {
  type CandidateRow,
  type FusedProduct,
  fuseRankedLists,
  selectRerankRows,
} from './fusion.ts';
import { type LiveSearchAdapter, readLiveCandidates } from './live-search.ts';
import { type SearchQuery, type StoredProduct, searchPhrases } from './rank.ts';
import { buildRerankPassage, type Reranker, rerankProducts } from './rerank.ts';
import { type SearchResult, toSearchResult } from './row-result.ts';
import type { VectorHit } from './semantic-search.ts';
import {
  attachSearchErrorTrace,
  buildTraceFinalResults,
  emptyStageOutputs,
  emptyStageTimings,
  type HybridSearchTrace,
  readNullableString,
  type SearchTraceErrorStage,
} from './trace-types.ts';

interface HybridOptions {
  catalog: CatalogSnapshotStore;
  logger: Logger;
  chainCap: number;
  rerankCap: number;
  resultLimit: number;
  searchVectors?: (
    phrase: string,
    country: CatalogScope['country'],
    phraseIndex?: number,
  ) => Promise<VectorHit[]>;
  onTiming?: (event: SearchTimingEvent) => void;
  liveAdapters?: ReadonlyMap<string, LiveSearchAdapter>;
  rerank: Reranker;
}

export interface SearchTimingEvent {
  stage:
    | 'keyword'
    | 'embedding'
    | 'zilliz'
    | 'semantic_branch'
    | 'semantic_phrase'
    | 'hydration';
  country: CatalogScope['country'];
  durationMs: number;
  phraseIndex?: number;
  reread?: boolean;
}

export interface SearchOutcome {
  items: SearchResult[];
  candidatesScored: number;
  rerankFallback?: boolean;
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

    const attachError = (
      error: unknown,
      errorStage: SearchTraceErrorStage,
    ): Error => {
      const target = error instanceof Error ? error : unavailable();
      attachSearchErrorTrace(target, {
        errorStage,
        errorCode: readErrorCode(target),
        timingsMs: { ...timingsMs },
        stageOutputs: structuredClone(stageOutputs),
        candidatesScored,
        shortlistCount,
      });
      return target;
    };

    const chainIds = new Set<string>();
    const liveSources = [];
    for (const source of sources) {
      if (!source.enabled || source.country !== country) continue;
      if (
        source.kind === 'local' &&
        source.adapterId === LOCAL_CATALOG_ADAPTER
      ) {
        for (const chainId of source.chainIds) chainIds.add(chainId);
        continue;
      }
      const adapter = options.liveAdapters?.get(source.adapterId);
      if (source.kind !== 'live' || !adapter) {
        const errorStage: SearchTraceErrorStage =
          source.kind === 'live' ? `live:${source.adapterId}` : 'unknown';
        throw attachError(unavailable(), errorStage);
      }
      liveSources.push({ id: source.adapterId, adapter });
    }
    liveSources.sort((a, b) => a.id.localeCompare(b.id));

    const scope = { country, chainIds: [...chainIds] };
    const phrases =
      query.queryType === 'sku' ? [query.q] : searchPhrases(query);
    const vectorLists = new Map<string, VectorHit[]>();
    let completedKeywords: RankedKeywordList[] = [];
    let retrievalError: Error | undefined;
    const recordVectorHits = () => {
      stageOutputs.vectorRawHits = phrases.flatMap((phrase) =>
        (vectorLists.get(phrase) ?? []).map(
          ({ documentId, similarity }, index) => ({
            phrase,
            rank: index + 1,
            documentId,
            similarity,
          }),
        ),
      );
    };
    const retrieve = async <T>(
      stage: 'local_db' | 'semantic',
      run: () => Promise<T>,
      record?: (result: T) => void,
    ): Promise<T> => {
      const timing = stage === 'local_db' ? 'localDbMs' : 'semanticMs';
      const started = performance.now();
      let result: T;
      try {
        result = await run();
      } catch (error) {
        if (!retrievalError) {
          timingsMs[timing] += elapsedMs(started);
          recordVectorHits();
          stageOutputs.keywordHits = traceKeywordHits(completedKeywords);
          retrievalError = attachError(error, stage);
        }
        throw retrievalError;
      }
      if (!retrievalError) {
        timingsMs[timing] += elapsedMs(started);
        record?.(result);
      }
      return result;
    };

    const lists: CandidateRow[][] = [];
    if (chainIds.size > 0) {
      if (query.queryType === 'sku') {
        const rows = await retrieve('local_db', () =>
          options.catalog.withSnapshot((reader) =>
            reader.findBySku(query.q, scope),
          ),
        );
        lists.push(rows.map(localRow));
      } else {
        const searchVectors = options.searchVectors;
        const keywordStarted = performance.now();
        const keywords = retrieve(
          'local_db',
          () =>
            readLocalKeywordPhase(
              options.catalog,
              phrases,
              scope,
              Boolean(searchVectors),
            ),
          ({ lists: ranked }) => {
            completedKeywords = ranked;
            recordTiming(options, {
              stage: 'keyword',
              country,
              durationMs: elapsedMs(keywordStarted),
            });
          },
        );
        const semanticBranchStarted = performance.now();
        const semantic = searchVectors
          ? phrases.map((phrase, phraseIndex) => {
              const semanticStarted = performance.now();
              return retrieve(
                'semantic',
                async () => {
                  try {
                    return await upstream('semantic', scope, () =>
                      searchVectors(phrase, country, phraseIndex),
                    );
                  } finally {
                    recordTiming(options, {
                      stage: 'semantic_phrase',
                      country,
                      phraseIndex,
                      durationMs: elapsedMs(semanticStarted),
                    });
                  }
                },
                (hits) => {
                  vectorLists.set(phrase, hits);
                },
              );
            })
          : [];
        let semanticBranch: Promise<VectorHit[][]>;
        if (semantic.length > 0) {
          semanticBranch = Promise.all(semantic).finally(() => {
            recordTiming(options, {
              stage: 'semantic_branch',
              country,
              durationMs: elapsedMs(semanticBranchStarted),
            });
          });
        } else {
          semanticBranch = Promise.resolve([]);
        }
        const [keywordPhase] = await Promise.all([keywords, semanticBranch]);
        recordVectorHits();

        const vectorIds = new Map(
          [...vectorLists]
            .filter(([, hits]) => hits.length > 0)
            .map(
              ([phrase, hits]) =>
                [phrase, hits.map(({ documentId }) => documentId)] as const,
            ),
        );
        let keywordLists = keywordPhase.lists;
        let resolvedLists: VectorProductList[] = [];
        if (vectorIds.size > 0) {
          const hydrationStarted = performance.now();
          const resolution = await retrieve('local_db', () =>
            resolveLocalVectorPhase(
              options.catalog,
              keywordPhase,
              vectorIds,
              scope,
            ),
          );
          recordTiming(options, {
            stage: 'hydration',
            country,
            durationMs: elapsedMs(hydrationStarted),
            reread: resolution.reread,
          });
          keywordLists = resolution.keywordLists;
          resolvedLists = resolution.vectorLists;
        }
        stageOutputs.keywordHits = traceKeywordHits(keywordLists);
        for (const [index, { phrase, hits }] of keywordLists.entries()) {
          lists.push(hits.map(({ product }) => localRow(product)));
          const resolved = resolvedLists[index];
          if (!resolved || !vectorIds.has(phrase)) continue;
          lists.push(resolved.products.map(localRow));
          for (const [rank, product] of resolved.products.entries()) {
            stageOutputs.vectorResolved.push(
              traceLocalHit(phrase, product, rank),
            );
          }
        }
      }
    }

    for (const [sourceIndex, { id, adapter }] of liveSources.entries()) {
      for (const q of phrases) {
        const liveStart = performance.now();
        let rows: CandidateRow[];
        try {
          rows = await upstream(id, scope, () =>
            readLiveCandidates(
              adapter,
              id,
              sourceIndex + 1,
              { queryType: query.queryType, q },
              country,
            ),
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
      return {
        items,
        candidatesScored,
        trace: { timingsMs, stageOutputs, shortlistCount: 0 },
      };
    }

    const fusionStart = performance.now();
    const fused = fuseRankedLists(lists, options.chainCap);
    const shortlist = selectRerankRows(fused, options.rerankCap);
    timingsMs.fusionMs = elapsedMs(fusionStart);
    shortlistCount = shortlist.length;
    stageOutputs.fusedResults = fused.map((group, index) => {
      const primary = group.rows[0];
      const sku = primary
        ? (primary.retailerSku ?? readNullableString(primary.data.itemCode))
        : null;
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
    let finalItems: SearchResult[];
    let rerankFallback = false;
    try {
      const items = await rerankProducts(shortlist, query, options.rerank);
      timingsMs.rerankMs = shortlist.length === 0 ? 0 : elapsedMs(rerankStart);
      options.logger.debug('search stage complete', {
        stage: 'rerank',
        country: scope.country,
        durationMs: timingsMs.rerankMs,
        resultCount: items.length,
      });
      finalItems = items.slice(0, options.resultLimit);
    } catch (error) {
      timingsMs.rerankMs = elapsedMs(rerankStart);
      rerankFallback = true;
      finalItems = rrfFallbackResults(fused, options.resultLimit);
      options.logger.warn('rerank failed; falling back to RRF ranking', {
        stage: 'rerank',
        fallback: 'rrf',
        country: scope.country,
        durationMs: timingsMs.rerankMs,
        shortlistCount,
        fallbackResultCount: finalItems.length,
        err: error,
      });
    }

    stageOutputs.finalResults = buildTraceFinalResults(finalItems);
    return {
      items: finalItems,
      candidatesScored,
      ...(rerankFallback ? { rerankFallback: true } : {}),
      trace: { timingsMs, stageOutputs, shortlistCount },
    };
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
        stage,
        country: scope.country,
        durationMs: Date.now() - started,
        resultCount: result.length,
      });
      return result;
    } catch (error) {
      options.logger.warn('search stage failed', {
        stage,
        country: scope.country,
        durationMs: Date.now() - started,
        err: error,
      });
      throw unavailable(error);
    }
  }
}

export type HybridSearch = ReturnType<typeof createHybridSearch>;

function unavailable(cause?: unknown): HttpError {
  return new HttpError(
    503,
    'UNAVAILABLE',
    'Search source unavailable',
    undefined,
    5,
    cause,
  );
}

function rrfFallbackResults(
  fused: readonly FusedProduct[],
  resultLimit: number,
): SearchResult[] {
  const results: SearchResult[] = [];
  for (const group of fused) {
    const primary = group.rows[0];
    if (!primary) continue;
    results.push(toSearchResult(primary.data, group.score));
    if (results.length >= resultLimit) break;
  }
  return results;
}

function readErrorCode(error: unknown): string {
  if (error instanceof HttpError) return error.code;
  return 'UNAVAILABLE';
}

function elapsedMs(started: number): number {
  return Math.max(0, Math.round(performance.now() - started));
}

function recordTiming(
  { onTiming, logger }: Pick<HybridOptions, 'onTiming' | 'logger'>,
  event: SearchTimingEvent,
): void {
  try {
    onTiming?.(event);
  } catch {
    logger.warn('Search timing callback failed', {
      flow: 'search',
      step: 'record_hybrid_timing',
      stage: event.stage,
    });
  }
}

function exactSkuResults(
  lists: readonly CandidateRow[][],
  sku: string,
): SearchResult[] {
  const byChain = new Map<string, CandidateRow>();
  for (const row of lists.flat()) {
    if (row.retailerSku === sku && !byChain.has(row.chainId))
      byChain.set(row.chainId, row);
  }
  return [...byChain.values()]
    .sort((a, b) => a.chainId.localeCompare(b.chainId))
    .map(({ data }) => toSearchResult(data, 10000));
}

function localRow(product: StoredProduct): CandidateRow {
  return {
    chainId: product.chainId,
    sourceId: LOCAL_CATALOG_ADAPTER,
    rowId: product.itemCode,
    sourcePriority: 0,
    retailerSku: product.itemCode,
    data: product,
  };
}

function traceKeywordHits(lists: readonly RankedKeywordList[]) {
  return lists.flatMap(({ phrase, hits }) =>
    hits.map(({ product }, index) => traceLocalHit(phrase, product, index)),
  );
}

function traceLocalHit(phrase: string, product: StoredProduct, index: number) {
  return {
    phrase,
    rank: index + 1,
    chainId: product.chainId,
    sku: product.itemCode,
    itemName: product.itemName,
  };
}
