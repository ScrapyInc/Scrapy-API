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

test('daily cap exceeded returns 429 with cap headers and charges nothing', async () => {
  const tierId = await harness.createTier({
    dailySearchCap: 1,
    creditPerSearch: 1,
    creditPerBatchQuery: 1,
  });
  const developer = await harness.createUser();
  await harness.assignTier(developer.userId, tierId);
  await harness.setBalance(developer.userId, 10);
  const headers = { authorization: `Bearer ${developer.apiKey}` };
  const url = '/v1/search?country=IL&queryType=name&q=milk';

  const first = await harness.app.inject({ method: 'GET', url, headers });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers['x-tier-cap-remaining'], '0');

  const second = await harness.app.inject({ method: 'GET', url, headers });
  assert.equal(second.statusCode, 429);
  assert.equal(second.json<{ error: { code: string } }>().error.code, 'TIER_CAP_EXCEEDED');
  assert.equal(second.headers['x-tier-cap-remaining'], '0');
  assert.ok(second.headers['retry-after']);
  assert.match(String(second.headers['x-tier-reset-at']), /^\d{4}-\d{2}-\d{2}T/);

  assert.equal(await harness.balanceOf(developer.userId), 9);
  assert.equal((await harness.transactionsOf(developer.userId)).length, 1);
});
