export const INTERNAL_COLUMNS = new Set([
  'runId',
  'updatedAt',
  'nameTokens',
  'normalizedName',
]);

export type SearchResult = Record<string, unknown> & { score: number };

export function toSearchResult(
  row: Record<string, unknown>,
  score: number,
): SearchResult {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (!INTERNAL_COLUMNS.has(key)) result[key] = value;
  }
  result.score = score;
  return result as SearchResult;
}
