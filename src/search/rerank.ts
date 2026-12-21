import { compareSourceRows, type RerankRow } from './fusion.ts';
import type { SearchQuery } from './rank.ts';
import { toSearchResult, type SearchResult } from './row-result.ts';

const MAX_PASSAGES = 512;
export type Reranker = (query: string, passages: readonly string[]) => Promise<readonly number[]>;

export function createNvidiaReranker(
  config: { model: string; nvidiaApiKey: string; timeoutMs: number },
  request: typeof fetch = fetch,
): Reranker {
  if (!/^nvidia\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(config.model)) throw new Error('Invalid NVIDIA reranker model');
  const endpoint = `https://ai.api.nvidia.com/v1/retrieval/${config.model}/reranking`;
  return async (query, passages) => {
    const signal = AbortSignal.timeout(config.timeoutMs);
    const scores: number[] = [];
    for (let offset = 0; offset < passages.length; offset += MAX_PASSAGES) {
      const batch = passages.slice(offset, offset + MAX_PASSAGES);
      const response = await request(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${config.nvidiaApiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: config.model, query: { text: query }, passages: batch.map((text) => ({ text })) }),
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`NVIDIA reranker returned HTTP ${response.status}`);
      }
      scores.push(...readScores(await response.json(), batch.length));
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
  const scores = await rerank(text, items.map(({ row }) => buildRerankPassage(row.data)));
  const ranked = items.map((item, index) => {
    const score = scores[index];
    if (score === undefined || !Number.isFinite(score)) throw new Error('Missing reranker score');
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

function readScores(response: unknown, count: number): number[] {
  const rankings = response && typeof response === 'object' && 'rankings' in response ? response.rankings : undefined;
  if (!Array.isArray(rankings) || rankings.length !== count) throw new Error('Invalid NVIDIA reranker response');
  const scores = new Map<number, number>();
  for (const entry of rankings) {
    const { index, logit } = entry ?? {};
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= count ||
      scores.has(index) || typeof logit !== 'number' || !Number.isFinite(logit)) {
      throw new Error('Invalid NVIDIA reranker response');
    }
    scores.set(index, logit);
  }
  return Array.from({ length: count }, (_, index) => scores.get(index)!);
}

export function buildRerankPassage(data: Record<string, unknown>): string {
  const text = (value: unknown): string => {
    if (typeof value === 'string' || typeof value === 'number') {
      return String(value).trim();
    }
    return '';
  };
  const name = text(data.itemName);
  const quantity = [text(data.quantity), text(data.unitQty)].filter(Boolean).join(' ');
  const description = text(data.manufactureItemDescription);
  const rendered = [name, text(data.manufactureName), quantity, description === name ? '' : description]
    .filter(Boolean)
    .join('\n');
  if (rendered) return rendered;
  const itemCode = text(data.itemCode);
  if (itemCode) return itemCode;
  return 'Product';
}
