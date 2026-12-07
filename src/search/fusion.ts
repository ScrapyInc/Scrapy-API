export interface CandidateRow {
  chainId: string;
  sourceId: string;
  rowId: string;
  sourcePriority: number;
  retailerSku?: string;
  data: Record<string, unknown>;
}

interface FusedProduct {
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
  const rows = new Map<string, CandidateRow>();
  const aliases = new Map<string, string>();
  const parents = new Map<string, string>();

  for (const row of lists.flat()) {
    const key = rowKey(row);
    if (rows.has(key)) continue;
    rows.set(key, row);
    for (const alias of productAliases(row)) {
      const match = aliases.get(alias);
      if (match === undefined) {
        aliases.set(alias, key);
      } else {
        const a = root(key);
        const b = root(match);
        if (a !== b) parents.set(a < b ? b : a, a < b ? a : b);
      }
    }
  }

  const groups = new Map<string, FusedProduct>();
  for (const [key, row] of rows) {
    const identity = root(key);
    const group = groups.get(identity) ?? { key: identity, chainId: row.chainId, score: 0, rows: [] };
    group.rows.push(row);
    groups.set(identity, group);
  }
  for (const list of lists) {
    const seen = new Set<string>();
    list.forEach((row, index) => {
      const identity = root(rowKey(row));
      const group = groups.get(identity);
      if (!group || seen.has(identity)) return;
      seen.add(identity);
      group.score += 1 / (k + index + 1);
    });
  }

  const chainCounts = new Map<string, number>();
  return [...groups.values()]
    .sort((a, b) => b.score - a.score || a.chainId.localeCompare(b.chainId) || a.key.localeCompare(b.key))
    .filter((group) => {
      const count = chainCounts.get(group.chainId) ?? 0;
      if (count >= chainCap) return false;
      chainCounts.set(group.chainId, count + 1);
      group.rows.sort(compareSourceRows);
      return true;
    });

  function root(key: string): string {
    let current = key;
    let parent = parents.get(current);
    while (parent !== undefined) {
      const next = parents.get(parent);
      if (next !== undefined) parents.set(current, next);
      current = parent;
      parent = next;
    }
    return current;
  }
}

export interface RerankRow {
  productKey: string;
  row: CandidateRow;
}

export function selectRerankRows(groups: readonly FusedProduct[], cap: number): RerankRow[] {
  const selected: RerankRow[] = [];
  const alternates: RerankRow[] = [];
  const differentOffers: RerankRow[] = [];
  for (const group of groups) {
    const [primary, ...rest] = group.rows;
    if (!primary) continue;
    selected.push({ productKey: group.key, row: primary });
    if (selected.length >= cap) return selected;
    for (const row of rest) {
      const differs = row.data.itemPrice !== primary.data.itemPrice || row.data.currency !== primary.data.currency;
      (differs ? differentOffers : alternates).push({ productKey: group.key, row });
    }
  }
  return [...selected, ...differentOffers, ...alternates].slice(0, cap);
}

export function compareSourceRows(a: CandidateRow, b: CandidateRow): number {
  return a.sourcePriority - b.sourcePriority || rowKey(a).localeCompare(rowKey(b));
}

function rowKey(row: CandidateRow): string {
  return JSON.stringify([row.chainId, row.sourceId, row.rowId]);
}

function productAliases(row: CandidateRow): string[] {
  const aliases: string[] = [];
  if (row.retailerSku?.trim()) aliases.push(JSON.stringify([row.chainId, 'sku', row.retailerSku]));
  const { itemName, manufactureName, quantity, unitQty } = row.data;
  if (typeof itemName === 'string' && itemName.trim() && typeof manufactureName === 'string' &&
    manufactureName.trim() && ((typeof quantity === 'string' && quantity.trim()) ||
    (typeof quantity === 'number' && Number.isFinite(quantity)))) {
    const unit = typeof unitQty === 'string' ? unitQty.trim() : '';
    aliases.push(JSON.stringify([row.chainId, 'package', itemName.trim(), manufactureName.trim(), String(quantity).trim(), unit]));
  }
  return aliases;
}
