import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { createHarness, type MeteringHarness } from './helpers.ts';

let harness: MeteringHarness;

before(async () => {
  harness = await createHarness();
});

after(async () => {
  await harness.cleanup();
  await harness.close();
});

test('successful metered calls return headers, deduct credits, and write ledger entries', async () => {
  const tierId = await harness.createTier({
    dailySearchCap: 5,
    creditPerSearch: 3,
    creditPerBatchQuery: 2,
  });
  const developer = await harness.createUser();
  await harness.assignTier(developer.userId, tierId);
  await harness.setBalance(developer.userId, 10);
  const headers = { authorization: `Bearer ${developer.apiKey}` };

  const search = await harness.app.inject({
    method: 'GET',
    url: '/v1/search?country=IL&queryType=name&q=milk',
    headers,
  });
  assert.equal(search.statusCode, 200);
  assert.equal(search.headers['x-credits-remaining'], '7');
  assert.equal(search.headers['x-tier-cap-remaining'], '4');
  assert.match(String(search.headers['x-tier-reset-at']), /^\d{4}-\d{2}-\d{2}T/);

  const batch = await harness.app.inject({
    method: 'POST',
    url: '/v1/search/batch?country=IL',
    headers,
    payload: {
      queries: [
        { id: 'one', queryType: 'name', q: 'milk' },
        { id: 'two', queryType: 'sku', q: '7290000000000' },
      ],
    },
  });
  assert.equal(batch.statusCode, 200);
  assert.equal(batch.headers['x-credits-remaining'], '3');
  assert.equal(batch.headers['x-tier-cap-remaining'], '3');

  assert.equal(await harness.balanceOf(developer.userId), 3);
  const transactions = await harness.transactionsOf(developer.userId);
  assert.equal(transactions.length, 2);
  assert.deepEqual(transactions.map((transaction) => transaction.amount), [-3, -4]);
  assert.equal(transactions[0]?.reason, 'api_call');
  assert.equal(transactions[0]?.referenceId, search.headers['x-request-id']);
  assert.equal(transactions[1]?.referenceId, batch.headers['x-request-id']);
});
