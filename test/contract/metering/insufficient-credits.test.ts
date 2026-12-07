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

test('insufficient credits returns 429 without executing the request or charging', async () => {
  const tierId = await harness.createTier({
    dailySearchCap: 5,
    creditPerSearch: 2,
    creditPerBatchQuery: 2,
  });
  const developer = await harness.createUser();
  await harness.assignTier(developer.userId, tierId);
  await harness.setBalance(developer.userId, 1);

  const response = await harness.app.inject({
    method: 'GET',
    url: '/v1/search?country=IL&queryType=name&q=milk',
    headers: { authorization: `Bearer ${developer.apiKey}` },
  });

  assert.equal(response.statusCode, 429);
  assert.equal(response.json<{ error: { code: string } }>().error.code, 'INSUFFICIENT_CREDITS');
  assert.equal(response.headers['x-credits-remaining'], '0');
  assert.equal(await harness.balanceOf(developer.userId), 1);
  assert.deepEqual(await harness.transactionsOf(developer.userId), []);
});
