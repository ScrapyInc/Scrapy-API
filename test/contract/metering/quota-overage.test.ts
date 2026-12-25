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

test('over-quota calls are served with credits and keep cap headers at zero', async () => {
  const tierId = await harness.createTier({
    dailySearchCap: 1,
    creditPerSearch: 1,
  });
  const developer = await harness.createUser();
  await harness.assignTier(developer.userId, tierId);
  await harness.setBalance(developer.userId, 10);
  const headers = { authorization: `Bearer ${developer.apiKey}` };
  const url = '/v1/search?country=IL&queryType=name&q=milk';

  const first = await harness.app.inject({ method: 'GET', url, headers });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers['x-tier-cap-remaining'], '0');
  assert.equal(first.headers['x-credits-remaining'], '10');

  const second = await harness.app.inject({ method: 'GET', url, headers });
  assert.equal(second.statusCode, 200);
  assert.equal(second.headers['x-tier-cap-remaining'], '0');
  assert.equal(second.headers['x-credits-remaining'], '9');
  assert.match(
    String(second.headers['x-tier-reset-at']),
    /^\d{4}-\d{2}-\d{2}T/,
  );

  assert.equal(await harness.balanceOf(developer.userId), 9);
  const transactions = await harness.transactionsOf(developer.userId);
  assert.equal(transactions.length, 1);
  assert.deepEqual(
    transactions.map((transaction) => transaction.amount),
    [-1],
  );
  const firstTx = must(transactions[0], 'expected transaction');
  assert.equal(firstTx.reason, 'api_call');
  assert.equal(firstTx.referenceId, second.headers['x-request-id']);
});
