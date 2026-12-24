export type QueryEmbedder = (
  phrase: string,
  signal?: AbortSignal,
) => Promise<readonly number[]>;

export interface GeminiQueryEmbedderConfig {
  model: string;
  apiKey: string;
  dimensions: number;
  timeoutMs: number;
  baseUrl?: string;
}

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const LEGACY_MODEL = 'gemini-embedding-001';

export function createGeminiQueryEmbedder(
  config: GeminiQueryEmbedderConfig,
  request: typeof fetch = fetch,
): QueryEmbedder {
  if (!Number.isInteger(config.dimensions) || config.dimensions < 1) {
    throw new Error('Query embedder dimensions must be a positive integer');
  }
  if (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0) {
    throw new Error(
      'Query embedder timeout must be a positive number of milliseconds',
    );
  }
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const slug = encodeURIComponent(config.model);

  return async (
    phrase: string,
    signal?: AbortSignal,
  ): Promise<readonly number[]> => {
    const isGemini2 = config.model !== LEGACY_MODEL;
    const body = isGemini2
      ? {
          model: `models/${config.model}`,
          content: {
            parts: [{ text: `task: search result | query: ${phrase}` }],
          },
          outputDimensionality: config.dimensions,
        }
      : {
          model: `models/${config.model}`,
          content: { parts: [{ text: phrase }] },
          taskType: 'RETRIEVAL_QUERY',
          outputDimensionality: config.dimensions,
        };
    const response = await request(`${baseUrl}/models/${slug}:embedContent`, {
      method: 'POST',
      headers: {
        'x-goog-api-key': config.apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: signal ?? AbortSignal.timeout(config.timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Query embedder returned HTTP ${response.status}`);
    }
    const result: unknown = await response.json();
    return readEmbedding(result, config.dimensions);
  };
}

function readEmbedding(result: unknown, dimensions: number): number[] {
  const embedding = object(object(result)?.embedding);
  const values: unknown = embedding?.values;
  if (!Array.isArray(values) || values.length !== dimensions) {
    throw new Error('Invalid Gemini query embedding');
  }
  for (const value of values) {
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      !Number.isFinite(Math.fround(value))
    ) {
      throw new Error('Invalid Gemini query embedding');
    }
  }
  const vector = values as number[];
  const norm = Math.hypot(...vector);
  if (!Number.isFinite(norm) || norm === 0) {
    throw new Error('Invalid Gemini query embedding');
  }
  return vector.map((value) => value / norm);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}
