import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { must } from '../../helpers/assert.ts';
import { createHarness, type MeteringHarness } from './helpers.ts';

let harness: MeteringHarness;

before(async () => {
  harness = await createHarness();
});

after(async () => {
  await harness.cleanup();
  await harness.close();
});

test('quota-covered calls return headers and charge nothing', async () => {
  const tierId = await harness.createTier({
    dailySearchCap: 5,
    creditPerSearch: 3,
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
  assert.equal(search.headers['x-credits-remaining'], '10');
  assert.equal(search.headers['x-tier-cap-remaining'], '4');
  assert.match(
    String(search.headers['x-tier-reset-at']),
    /^\d{4}-\d{2}-\d{2}T/,
  );

  assert.equal(await harness.balanceOf(developer.userId), 10);
  assert.deepEqual(await harness.transactionsOf(developer.userId), []);
});

test('over-quota calls deduct credits and write ledger entries', async () => {
  const tierId = await harness.createTier({
    dailySearchCap: 0,
    creditPerSearch: 3,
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
  assert.equal(search.headers['x-tier-cap-remaining'], '0');
  assert.match(
    String(search.headers['x-tier-reset-at']),
    /^\d{4}-\d{2}-\d{2}T/,
  );

  assert.equal(await harness.balanceOf(developer.userId), 7);
  const transactions = await harness.transactionsOf(developer.userId);
  assert.equal(transactions.length, 1);
  assert.deepEqual(
    transactions.map((transaction) => transaction.amount),
    [-3],
  );
  const firstTx = must(transactions[0], 'expected transaction');
  assert.equal(firstTx.reason, 'api_call');
  assert.equal(firstTx.referenceId, search.headers['x-request-id']);
});
