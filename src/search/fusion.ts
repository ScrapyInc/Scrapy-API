export interface CandidateRow {
  chainId: string;
  sourceId: string;
  rowId: string;
  sourcePriority: number;
  retailerSku?: string;
  data: Record<string, unknown>;
}

export interface FusedProduct {
  key: string;
  chainId: string;
  score: number;
  rows: CandidateRow[];
}

export function fuseRankedLists(
  lists: readonly (readonly CandidateRow[])[],
  chainCap: number,
  k = 60,
): FusedProduct[] {
  const groups = new Map<string, FusedProduct>();
  const sourceProducts = new Map<string, FusedProduct>();
  for (const list of lists) {
    const rankedProducts = new Set<string>();
    list.forEach((row, index) => {
      const sourceRow = rowKey(row);
      let group = sourceProducts.get(sourceRow);
      if (!group) {
        const key = productKey(row);
        group = groups.get(key) ?? {
          key,
          chainId: row.chainId,
          score: 0,
          rows: [],
        };
        groups.set(key, group);
        sourceProducts.set(sourceRow, group);
        group.rows.push(row);
      }
      if (rankedProducts.has(group.key)) return;
      rankedProducts.add(group.key);
      group.score += 1 / (k + index + 1);
    });
  }

  const chainCounts = new Map<string, number>();
  return [...groups.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.chainId.localeCompare(b.chainId) ||
        a.key.localeCompare(b.key),
    )
    .filter((group) => {
      const count = chainCounts.get(group.chainId) ?? 0;
      if (count >= chainCap) return false;
      chainCounts.set(group.chainId, count + 1);
      group.rows.sort(compareSourceRows);
      return true;
    });
}

export interface RerankRow {
  productKey: string;
  row: CandidateRow;
}

export function selectRerankRows(
  groups: readonly FusedProduct[],
  cap: number,
): RerankRow[] {
  const selected: RerankRow[] = [];
  const alternates: RerankRow[] = [];
  const differentOffers: RerankRow[] = [];
  for (const group of groups) {
    const [primary, ...rest] = group.rows;
    if (!primary) continue;
    selected.push({ productKey: group.key, row: primary });
    if (selected.length >= cap) return selected;
    for (const row of rest) {
      const differs =
        row.data.itemPrice !== primary.data.itemPrice ||
        row.data.currency !== primary.data.currency;
      (differs ? differentOffers : alternates).push({
        productKey: group.key,
        row,
      });
    }
  }
  return [...selected, ...differentOffers, ...alternates].slice(0, cap);
}

export function compareSourceRows(a: CandidateRow, b: CandidateRow): number {
  return (
    a.sourcePriority - b.sourcePriority || rowKey(a).localeCompare(rowKey(b))
  );
}

function rowKey(row: CandidateRow): string {
  return JSON.stringify([row.chainId, row.sourceId, row.rowId]);
}

function productKey(row: CandidateRow): string {
  if (row.retailerSku?.trim()) {
    return JSON.stringify(['sku', row.chainId, row.retailerSku]);
  }
  return JSON.stringify(['row', row.chainId, row.sourceId, row.rowId]);
}
