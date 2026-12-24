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

test('insufficient credits after quota exhaustion returns 429 without executing the request or charging', async () => {
  const tierId = await harness.createTier({
    dailySearchCap: 1,
    creditPerSearch: 2,
  });
  const developer = await harness.createUser();
  await harness.assignTier(developer.userId, tierId);
  await harness.setBalance(developer.userId, 1);
  const headers = { authorization: `Bearer ${developer.apiKey}` };
  const url = '/v1/search?country=IL&queryType=name&q=milk';

  const free = await harness.app.inject({ method: 'GET', url, headers });
  assert.equal(free.statusCode, 200);
  assert.equal(free.headers['x-credits-remaining'], '1');
  assert.equal(free.headers['x-tier-cap-remaining'], '0');

  const response = await harness.app.inject({ method: 'GET', url, headers });

  assert.equal(response.statusCode, 429);
  assert.equal(
    response.json<{ error: { code: string } }>().error.code,
    'INSUFFICIENT_CREDITS',
  );
  assert.equal(response.headers['x-credits-remaining'], '0');
  assert.equal(response.headers['x-tier-cap-remaining'], '0');
  assert.equal(response.headers['retry-after'], '0');
  assert.equal(await harness.balanceOf(developer.userId), 1);
  assert.deepEqual(await harness.transactionsOf(developer.userId), []);
});
