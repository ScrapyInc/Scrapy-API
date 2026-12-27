import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import {
  LOCAL_CATALOG_ADAPTER,
  type MarketRegistry,
} from '../contracts/markets.ts';
import {
  type CatalogScope,
  type CatalogStore,
  runSearch,
} from '../db/catalog.ts';
import { HttpError } from '../http/errors.ts';
import {
  parseSearchCountry,
  parseSearchQuery,
  rejectUnknownQueryKeys,
} from '../http/search-input.ts';
import type { Logger } from '../logger/types.ts';
import type { HybridSearch, SearchOutcome } from './hybrid-search.ts';
import {
  attachSearchErrorTrace,
  buildTraceFinalResults,
  emptyStageOutputs,
  readSearchErrorTrace,
  type SearchTraceConfigSnapshot,
  type SearchTraceErrorStage,
  type SearchTraceMode,
  type SearchTraceRecord,
  type SearchTraceSink,
  type SearchTraceSource,
  type SearchTraceTimingsMs,
} from './trace-types.ts';

export interface SearchConfig {
  markets: MarketRegistry;
  chainShortlistCap: number;
  hybridSearch?: HybridSearch;
  traceSink?: SearchTraceSink;
  traceConfigSnapshot?: SearchTraceConfigSnapshot;
}

const QueryObjectSchema = z.looseObject({});

export function parseSearchRequest(input: unknown, markets: MarketRegistry) {
  const parsedInput = QueryObjectSchema.safeParse(input);
  const query: { [key: string]: unknown } = parsedInput.success
    ? parsedInput.data
    : {};
  rejectUnknownQueryKeys(query, [
    'country',
    'queryType',
    'q',
    'alternativeQuery',
  ]);
  const country = parseSearchCountry(query.country, markets);
  const parsed = parseSearchQuery({
    queryType: query.queryType,
    q: query.q,
    alternativeQuery: query.alternativeQuery,
  });
  return { country, parsed };
}

export function createSearchExecutor(
  store: CatalogStore,
  {
    markets,
    chainShortlistCap,
    hybridSearch,
    traceSink,
    traceConfigSnapshot,
  }: SearchConfig,
  logger: Logger,
  event: SearchTraceSource,
) {
  const configSnapshot =
    traceConfigSnapshot ?? defaultConfigSnapshot(chainShortlistCap);
  const searchMode: SearchTraceMode = hybridSearch ? 'hybrid' : 'keyword_only';

  return async (
    request: FastifyRequest,
    { country, parsed }: ReturnType<typeof parseSearchRequest>,
  ): Promise<SearchOutcome> => {
    request.observation.queryType = parsed.queryType;
    const started = Date.now();
    const startedPerf = performance.now();
    let enteredLocalDb = false;

    try {
      let result: SearchOutcome;
      if (hybridSearch) {
        result = await guardDatabase(() =>
          hybridSearch(parsed, country, markets.sourcesFor(country)),
        );
      } else {
        result = await guardDatabase(() => {
          const scope = catalogScope(country, markets);
          enteredLocalDb = true;
          return runSearch(store, parsed, chainShortlistCap, scope);
        });
      }

      const totalMs = elapsedMs(startedPerf);
      request.observation.resultCount = result.items.length;
      logger.info(event, {
        requestId: request.id,
        queryType: parsed.queryType,
        country,
        resultCount: result.items.length,
        candidatesScored: result.candidatesScored,
        ...(result.rerankFallback ? { rerankFallback: true } : {}),
        [hybridSearch ? 'searchMs' : 'databaseMs']: Date.now() - started,
      });

      if (traceSink) {
        const record = buildSuccessTrace({
          requestId: request.id,
          source: event,
          country,
          parsed,
          searchMode,
          configSnapshot,
          totalMs,
          result,
        });
        recordTraceSafely(traceSink, record, logger);
      }

      return result;
    } catch (error) {
      if (traceSink && shouldTraceError(error)) {
        const record = buildErrorTrace({
          requestId: request.id,
          source: event,
          country,
          parsed,
          searchMode,
          configSnapshot,
          totalMs: elapsedMs(startedPerf),
          enteredLocalDb,
          error,
        });
        recordTraceSafely(traceSink, record, logger);
      }
      throw error;
    }
  };
}

export function createSearchRunner(
  store: CatalogStore,
  config: SearchConfig,
  logger: Logger,
  event: SearchTraceSource,
) {
  const execute = createSearchExecutor(store, config, logger, event);
  return async (
    request: FastifyRequest,
    input: ReturnType<typeof parseSearchRequest>,
  ) => {
    const outcome = await execute(request, input);
    return outcome.items;
  };
}

function buildSuccessTrace(input: {
  requestId: string;
  source: SearchTraceSource;
  country: string;
  parsed: ReturnType<typeof parseSearchRequest>['parsed'];
  searchMode: SearchTraceMode;
  configSnapshot: SearchTraceConfigSnapshot;
  totalMs: number;
  result: SearchOutcome;
}): SearchTraceRecord {
  const { result, totalMs, searchMode } = input;
  const stageTrace = result.trace;
  const stageOutputs = stageTrace
    ? stageTrace.stageOutputs
    : {
        ...emptyStageOutputs(),
        finalResults: buildTraceFinalResults(result.items),
      };
  const fallbackLocalDbMs = searchMode === 'keyword_only' ? totalMs : 0;
  const timingsMs = resolveTimingsMs(
    totalMs,
    stageTrace?.timingsMs,
    fallbackLocalDbMs,
  );
  const shortlistCount = stageTrace ? stageTrace.shortlistCount : 0;

  return {
    requestId: input.requestId,
    createdAt: new Date().toISOString(),
    source: input.source,
    country: input.country,
    queryType: input.parsed.queryType,
    q: input.parsed.q,
    alternativeQuery: input.parsed.alternativeQuery ?? null,
    searchMode,
    status: 'ok',
    errorStage: null,
    errorCode: null,
    configSnapshot: input.configSnapshot,
    timingsMs,
    stageOutputs,
    candidatesScored: result.candidatesScored,
    shortlistCount,
    resultCount: result.items.length,
  };
}

function buildErrorTrace(input: {
  requestId: string;
  source: SearchTraceSource;
  country: string;
  parsed: ReturnType<typeof parseSearchRequest>['parsed'];
  searchMode: SearchTraceMode;
  configSnapshot: SearchTraceConfigSnapshot;
  totalMs: number;
  enteredLocalDb: boolean;
  error: unknown;
}): SearchTraceRecord {
  const attached = readSearchErrorTrace(input.error);
  let errorStage: SearchTraceErrorStage;
  if (attached) {
    errorStage = attached.errorStage;
  } else if (input.enteredLocalDb) {
    errorStage = 'local_db';
  } else {
    errorStage = 'unknown';
  }

  let errorCode: string;
  if (attached) {
    errorCode = attached.errorCode;
  } else if (input.error instanceof HttpError) {
    errorCode = input.error.code;
  } else {
    errorCode = 'UNAVAILABLE';
  }

  const fallbackLocalDbMs = input.enteredLocalDb ? input.totalMs : 0;
  const timingsMs = resolveTimingsMs(
    input.totalMs,
    attached?.timingsMs,
    fallbackLocalDbMs,
  );

  return {
    requestId: input.requestId,
    createdAt: new Date().toISOString(),
    source: input.source,
    country: input.country,
    queryType: input.parsed.queryType,
    q: input.parsed.q,
    alternativeQuery: input.parsed.alternativeQuery ?? null,
    searchMode: input.searchMode,
    status: 'error',
    errorStage,
    errorCode,
    configSnapshot: input.configSnapshot,
    timingsMs,
    stageOutputs: attached ? attached.stageOutputs : emptyStageOutputs(),
    candidatesScored: attached ? attached.candidatesScored : 0,
    shortlistCount: attached ? attached.shortlistCount : 0,
    resultCount: 0,
  };
}

function resolveTimingsMs(
  totalMs: number,
  stageTimings: Omit<SearchTraceTimingsMs, 'totalMs'> | undefined,
  fallbackLocalDbMs: number,
): SearchTraceTimingsMs {
  if (stageTimings) {
    return { totalMs, ...stageTimings };
  }
  return {
    totalMs,
    semanticMs: 0,
    localDbMs: fallbackLocalDbMs,
    liveMs: 0,
    fusionMs: 0,
    rerankMs: 0,
  };
}

function shouldTraceError(error: unknown): boolean {
  if (error instanceof HttpError) {
    return error.statusCode >= 500;
  }
  return true;
}

function recordTraceSafely(
  traceSink: SearchTraceSink,
  record: SearchTraceRecord,
  logger: Logger,
): void {
  try {
    traceSink.record(record);
  } catch {
    logger.warn('search trace enqueue failed', { requestId: record.requestId });
  }
}

function defaultConfigSnapshot(
  chainShortlistCap: number,
): SearchTraceConfigSnapshot {
  return {
    appVersion: 'unknown',
    chainShortlistCap,
    rerankLenCap: 60,
    rerankResultLimit: 10,
    rrfK: 60,
    embeddingModel: null,
    vectorDimensions: null,
    vectorTopK: null,
    similarityThreshold: null,
    zillizCollection: null,
    rerankModel: null,
  };
}

function elapsedMs(started: number): number {
  return Math.max(0, Math.round(performance.now() - started));
}

function catalogScope(
  country: CatalogScope['country'],
  markets: MarketRegistry,
): CatalogScope {
  const chainIds = new Set<string>();
  for (const source of markets.sourcesFor(country)) {
    if (source.kind !== 'local' || source.adapterId !== LOCAL_CATALOG_ADAPTER) {
      throw new HttpError(
        503,
        'UNAVAILABLE',
        'Search source unavailable',
        undefined,
        5,
      );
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
    const wrapped = new HttpError(
      503,
      'UNAVAILABLE',
      'Database unavailable',
      undefined,
      5,
      error,
    );
    const attached = readSearchErrorTrace(error);
    if (attached) {
      attachSearchErrorTrace(wrapped, attached);
    }
    throw wrapped;
  }
}
