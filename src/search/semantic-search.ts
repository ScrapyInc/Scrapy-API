import { isCountryCode, type CountryCode } from '../contracts/chains.ts';

const EMBEDDING_ENDPOINT = 'https://integrate.api.nvidia.com/v1/embeddings';
const FULL_DIMENSIONS = 2048;

export interface SemanticSearchConfig {
  embeddingModel: string;
  nvidiaApiKey: string;
  zillizUri: string;
  zillizToken: string;
  collection: string;
  dimensions: 768 | 2048;
  topK: number;
  similarityThreshold?: number;
  timeoutMs: number;
}

export interface VectorHit {
  documentId: string;
  similarity: number;
}

export function createSemanticSearch(config: SemanticSearchConfig, request: typeof fetch = fetch) {
  const cluster = new URL(config.zillizUri);
  if (cluster.protocol !== 'https:' || cluster.username || cluster.password || cluster.origin === 'null') {
    throw new Error('Invalid Zilliz cluster URL');
  }
  const searchEndpoint = new URL('/v2/vectordb/entities/search', cluster);

  return async (phrase: string, country: CountryCode): Promise<VectorHit[]> => {
    if (!isCountryCode(country)) throw new Error('Invalid vector search country');
    const signal = AbortSignal.timeout(config.timeoutMs);
    const embedding = await post(EMBEDDING_ENDPOINT, config.nvidiaApiKey, {
      model: config.embeddingModel,
      input: [phrase],
      input_type: 'query',
      dimensions: FULL_DIMENSIONS,
      encoding_format: 'float',
    }, signal);
    const vector = readEmbedding(await embedding.json(), config.dimensions);
    const search = await post(searchEndpoint, config.zillizToken, {
      collectionName: config.collection,
      annsField: `vector${config.dimensions}`,
      filter: `country_code == "${country}"`,
      data: [vector],
      limit: config.topK,
      searchParams: { metricType: 'COSINE' },
    }, signal);
    // Zilliz primary keys are Int64. Preserve the JSON token before Number
    // rounding can turn a hit into a different catalog document ID.
    const result: unknown = JSON.parse(await search.text(), (key, value: unknown, context?: { source?: string }) => {
      if ((key === 'primary_key' || key === 'id') && typeof value === 'number') {
        return context?.source;
      }
      return value;
    });
    return readHits(result, config.topK, config.similarityThreshold);
  };

  async function post(url: string | URL, token: string, body: unknown, signal: AbortSignal): Promise<Response> {
    const response = await request(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Semantic search upstream returned HTTP ${response.status}`);
    }
    return response;
  }
}

function readEmbedding(result: unknown, dimensions: SemanticSearchConfig['dimensions']): number[] {
  const data = object(result)?.data;
  const entry = Array.isArray(data) && data.length === 1 ? object(data[0]) : undefined;
  const vector: unknown = entry?.embedding;
  if (entry?.index !== 0 || !Array.isArray(vector) || vector.length !== FULL_DIMENSIONS ||
    !vector.every((value: unknown) => typeof value === 'number' && Number.isFinite(Math.fround(value)))) {
    throw new Error('Invalid NVIDIA query embedding');
  }
  const selected = (vector as number[]).slice(0, dimensions);
  const norm = Math.hypot(...selected);
  if (norm === 0) throw new Error('Invalid NVIDIA query embedding');
  return dimensions === FULL_DIMENSIONS ? selected : selected.map((value) => value / norm);
}

function readHits(result: unknown, topK: number, threshold?: number): VectorHit[] {
  const response = object(result);
  if (response?.code !== 0 || !Array.isArray(response.data)) {
    throw new Error('Invalid Zilliz search response');
  }
  const hits = response.data.map((row: unknown): VectorHit => {
    const entry = object(row);
    const documentId = entry?.primary_key ?? entry?.id;
    const similarity = entry?.distance;
    if (typeof documentId !== 'string' || !/^[1-9]\d{0,18}$/.test(documentId) ||
      BigInt(documentId) > 9_223_372_036_854_775_807n ||
      typeof similarity !== 'number' || !Number.isFinite(similarity)) {
      throw new Error('Invalid Zilliz search hit');
    }
    return { documentId, similarity };
  });
  return hits
    .filter(({ similarity }) => threshold === undefined || similarity >= threshold)
    .sort((left, right) => right.similarity - left.similarity)
    .slice(0, topK);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}
