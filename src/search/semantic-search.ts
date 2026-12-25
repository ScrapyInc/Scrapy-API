import { z } from 'zod';

import { type CountryCode, parseCountryCode } from '../contracts/chains.ts';
import type { QueryEmbedder } from './query-embedder.ts';

const VECTOR_FIELD = 'vector';

export interface SemanticSearchConfig {
  zillizUri: string;
  zillizToken: string;
  collection: string;
  topK: number;
  similarityThreshold?: number;
  timeoutMs: number;
}

export interface VectorHit {
  documentId: string;
  similarity: number;
}

export interface SemanticTimingEvent {
  stage: 'embedding' | 'zilliz';
  country: CountryCode;
  durationMs: number;
  phraseIndex?: number;
}

export function createSemanticSearch(
  config: SemanticSearchConfig,
  embedQuery: QueryEmbedder,
  request: typeof fetch = fetch,
  onTiming?: (event: SemanticTimingEvent) => void,
) {
  const cluster = new URL(config.zillizUri);
  if (
    cluster.protocol !== 'https:' ||
    cluster.username ||
    cluster.password ||
    cluster.origin === 'null'
  ) {
    throw new Error('Invalid Zilliz cluster URL');
  }
  const searchEndpoint = new URL('/v2/vectordb/entities/search', cluster);

  return async (
    phrase: string,
    country: CountryCode,
    phraseIndex?: number,
  ): Promise<VectorHit[]> => {
    if (parseCountryCode(country) === undefined)
      throw new Error('Invalid vector search country');
    const signal = AbortSignal.timeout(config.timeoutMs);
    const embeddingStarted = performance.now();
    let vector: readonly number[];
    try {
      vector = await embedQuery(phrase, signal);
    } finally {
      recordTiming(onTiming, {
        stage: 'embedding',
        country,
        ...(phraseIndex === undefined ? {} : { phraseIndex }),
        durationMs: elapsedMs(embeddingStarted),
      });
    }
    const zillizStarted = performance.now();
    try {
      const search = await post(
        searchEndpoint,
        config.zillizToken,
        {
          collectionName: config.collection,
          annsField: VECTOR_FIELD,
          filter: `country_code == "${country}"`,
          data: [vector],
          limit: config.topK,
          searchParams: { metricType: 'COSINE' },
        },
        signal,
      );
      const result: unknown = JSON.parse(
        await search.text(),
        (key, value: unknown, context?: { source?: string }) => {
          if (
            (key === 'primary_key' || key === 'id') &&
            typeof value === 'number'
          ) {
            return context?.source;
          }
          return value;
        },
      );
      return readHits(result, config.topK, config.similarityThreshold);
    } finally {
      recordTiming(onTiming, {
        stage: 'zilliz',
        country,
        ...(phraseIndex === undefined ? {} : { phraseIndex }),
        durationMs: elapsedMs(zillizStarted),
      });
    }
  };

  async function post(
    url: string | URL,
    token: string,
    body: unknown,
    signal: AbortSignal,
  ): Promise<Response> {
    const response = await request(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        `Semantic search upstream returned HTTP ${response.status}`,
      );
    }
    return response;
  }
}

function elapsedMs(started: number): number {
  return Math.max(0, Math.round(performance.now() - started));
}

function recordTiming(
  onTiming: ((event: SemanticTimingEvent) => void) | undefined,
  event: SemanticTimingEvent,
): void {
  try {
    onTiming?.(event);
  } catch {
    console.warn('Search timing callback failed', {
      flow: 'search',
      step: 'record_semantic_timing',
      stage: event.stage,
    });
  }
}

const ZillizHitSchema = z.looseObject({
  primary_key: z.unknown().optional(),
  id: z.unknown().optional(),
  distance: z.number(),
});

const ZillizResponseSchema = z.looseObject({
  code: z.literal(0),
  data: z.array(ZillizHitSchema),
});

function readHits(
  result: unknown,
  topK: number,
  threshold?: number,
): VectorHit[] {
  const parsed = ZillizResponseSchema.safeParse(result);
  if (!parsed.success) {
    throw new Error('Invalid Zilliz search response');
  }
  const hits = parsed.data.data.map((entry): VectorHit => {
    const documentId = entry.primary_key ?? entry.id;
    const similarity = entry.distance;
    if (
      typeof documentId !== 'string' ||
      !/^[1-9]\d{0,18}$/.test(documentId) ||
      BigInt(documentId) > 9_223_372_036_854_775_807n ||
      !Number.isFinite(similarity)
    ) {
      throw new Error('Invalid Zilliz search hit');
    }
    return { documentId, similarity };
  });
  return hits
    .filter(
      ({ similarity }) => threshold === undefined || similarity >= threshold,
    )
    .sort((left, right) => right.similarity - left.similarity)
    .slice(0, topK);
}
