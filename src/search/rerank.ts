import { z } from 'zod';

import { compareSourceRows, type RerankRow } from './fusion.ts';
import type { SearchQuery } from './rank.ts';
import { type SearchResult, toSearchResult } from './row-result.ts';

const COHERE_RERANK_URL = 'https://api.cohere.com/v2/rerank';
const COHERE_BATCH_SIZE = 1_000;
export type Reranker = (
  query: string,
  passages: readonly string[],
) => Promise<readonly number[]>;

export function createCohereReranker(
  config: { model: string; apiKey: string; timeoutMs: number },
  request: typeof fetch = fetch,
): Reranker {
  return async (query, passages) => {
    const signal = AbortSignal.timeout(config.timeoutMs);
    const scores: number[] = [];
    for (
      let offset = 0;
      offset < passages.length;
      offset += COHERE_BATCH_SIZE
    ) {
      const documents = passages.slice(offset, offset + COHERE_BATCH_SIZE);
      const response = await request(COHERE_RERANK_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: config.model, query, documents }),
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(
          `Cohere reranker failed (${config.model}): HTTP ${response.status}`,
        );
      }
      scores.push(...readScores(await response.json(), documents.length));
    }
    return scores;
  };
}

export async function rerankProducts(
  items: readonly RerankRow[],
  query: Pick<SearchQuery, 'q' | 'alternativeQuery'>,
  rerank: Reranker,
): Promise<SearchResult[]> {
  if (items.length === 0) return [];
  let text = query.q;
  if (query.alternativeQuery && query.alternativeQuery !== query.q) {
    text += `\nAlternative wording: ${query.alternativeQuery}`;
  }
  const scores = await rerank(
    text,
    items.map(({ row }) => buildRerankPassage(row.data)),
  );
  const ranked = items.map((item, index) => {
    const score = scores[index];
    if (score === undefined || !Number.isFinite(score))
      throw new Error('Missing reranker score');
    return { ...item, score };
  });
  ranked.sort((a, b) => b.score - a.score || compareSourceRows(a.row, b.row));
  const seen = new Set<string>();
  const results: SearchResult[] = [];
  for (const { productKey, row, score } of ranked) {
    if (seen.has(productKey)) continue;
    seen.add(productKey);
    results.push(toSearchResult(row.data, score));
  }
  return results;
}

const CohereRerankResponseSchema = z.looseObject({
  results: z.array(
    z.looseObject({
      index: z.number().int().nonnegative(),
      relevance_score: z.number(),
    }),
  ),
});

function readScores(response: unknown, count: number): number[] {
  const parsed = CohereRerankResponseSchema.safeParse(response);
  if (!parsed.success || parsed.data.results.length !== count) {
    throw new Error('Invalid Cohere reranker response');
  }
  const scores = new Map<number, number>();
  for (const entry of parsed.data.results) {
    const { index, relevance_score: relevanceScore } = entry;
    if (
      index >= count ||
      scores.has(index) ||
      !Number.isFinite(relevanceScore)
    ) {
      throw new Error('Invalid Cohere reranker response');
    }
    scores.set(index, relevanceScore);
  }
  const ordered: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const score = scores.get(index);
    if (score === undefined) {
      throw new Error('Invalid Cohere reranker response');
    }
    ordered.push(score);
  }
  return ordered;
}

export function buildRerankPassage(data: Record<string, unknown>): string {
  const text = (value: unknown): string => {
    if (typeof value === 'string' || typeof value === 'number') {
      return String(value).trim();
    }
    return '';
  };
  const name = text(data.itemName);
  const quantity = [text(data.quantity), text(data.unitQty)]
    .filter(Boolean)
    .join(' ');
  const description = text(data.manufactureItemDescription);
  const rendered = [
    name,
    text(data.manufactureName),
    quantity,
    description === name ? '' : description,
  ]
    .filter(Boolean)
    .join('\n');
  if (rendered) return rendered;
  const itemCode = text(data.itemCode);
  if (itemCode) return itemCode;
  return 'Product';
}
