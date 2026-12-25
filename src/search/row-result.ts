export const INTERNAL_COLUMNS = new Set([
  'runId',
  'updatedAt',
  'nameTokens',
  'normalizedName',
]);

export type SearchResult = { [key: string]: unknown } & { score: number };

export function toSearchResult(
  row: { [key: string]: unknown },
  score: number,
): SearchResult {
  const result: { [key: string]: unknown } = {};
  for (const [key, value] of Object.entries(row)) {
    if (!INTERNAL_COLUMNS.has(key)) result[key] = value;
  }
  return { ...result, score };
}
