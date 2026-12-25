import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type CandidateRow,
  fuseRankedLists,
  selectRerankRows,
} from '../../src/search/fusion.ts';
import { must } from '../helpers/assert.ts';

function candidate(
  rowId: string,
  fields: Partial<CandidateRow> = {},
): CandidateRow {
  return {
    chainId: 'carrefour',
    sourceId: 'catalog',
    rowId,
    sourcePriority: 0,
    data: {},
    ...fields,
  };
}

test('fusion keeps the best position per list and retains distinct source rows', () => {
  const catalog = candidate('00123', { retailerSku: '00123' });
  const live = candidate('remote-8', {
    retailerSku: '00123',
    sourceId: 'live',
    sourcePriority: 1,
  });
  const otherChain = candidate('00123', {
    retailerSku: '00123',
    chainId: 'shufersal',
  });
  const result = fuseRankedLists(
    [
      [catalog, catalog, otherChain],
      [live, otherChain],
    ],
    6,
    60,
  );
  assert.equal(result.length, 2);
  const group0 = must(result[0], 'group 0');
  const group1 = must(result[1], 'group 1');
  assert.equal(group0.score, 2 / 61);
  assert.deepEqual(group0.rows, [catalog, live]);
  assert.equal(group1.score, 1 / 63 + 1 / 62);
  assert.deepEqual(group1.rows, [otherChain]);
});

test('fusion uses exact chain and retailer SKU even when product metadata matches', () => {
  const fields = {
    itemName: 'Oat Milk',
    manufactureName: 'Example',
    quantity: '500',
    unitQty: 'ml',
  };
  const first = candidate('a', { retailerSku: '00123', data: fields });
  const differentSku = candidate('b', { retailerSku: '123', data: fields });
  const sameSku = candidate('c', {
    retailerSku: '00123',
    sourceId: 'live',
    sourcePriority: 1,
  });
  const noSku = candidate('d', { sourceId: 'live', data: fields });
  const blankSku = candidate('e', {
    retailerSku: ' ',
    sourceId: 'live',
    data: fields,
  });
  const result = fuseRankedLists(
    [
      [first, differentSku, noSku],
      [sameSku, noSku, blankSku],
    ],
    6,
    60,
  );
  assert.deepEqual(
    result.map(({ rows }) => rows.map(({ rowId }) => rowId)),
    [['a', 'c'], ['d'], ['b'], ['e']],
  );
  assert.equal(result[0]?.score, 2 / 61);
  assert.equal(result[1]?.score, 1 / 63 + 1 / 62);
});

test('reranking reserves one row per product before prioritizing alternate prices', () => {
  const a = candidate('a', {
    retailerSku: 'a',
    data: { itemPrice: '2', currency: 'ILS' },
  });
  const same = candidate('same', {
    retailerSku: 'a',
    sourceId: 'live',
    sourcePriority: 1,
    data: a.data,
  });
  const b = candidate('b', {
    retailerSku: 'b',
    data: { itemPrice: '4', currency: 'ILS' },
  });
  const different = candidate('different', {
    retailerSku: 'b',
    sourceId: 'live',
    sourcePriority: 1,
    data: { itemPrice: '5', currency: 'ILS' },
  });
  const c = candidate('c', { chainId: 'shufersal' });
  const groups = fuseRankedLists(
    [
      [a, b, c],
      [same, different],
    ],
    6,
    60,
  );
  assert.deepEqual(
    selectRerankRows(groups, 2).map(({ row }) => row.rowId),
    ['a', 'b'],
  );
  assert.deepEqual(
    selectRerankRows(groups, 4).map(({ row }) => row.rowId),
    ['a', 'b', 'c', 'different'],
  );
  assert.equal(fuseRankedLists([[a, b, c]], 1, 60).length, 2);
});
