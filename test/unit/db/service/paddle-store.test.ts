import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { SqlClient, SqlPool } from '../../../../src/db/rows.ts';
import type { SubscriptionProjection } from '../../../../src/db/service/paddle-store.ts';
import { PgPaddleStore } from '../../../../src/db/service/paddle-store.ts';
import type { UserSubscription } from '../../../../src/db/service/types.ts';
import { must } from '../../../helpers/assert.ts';

interface Response {
  rows?: { [column: string]: unknown }[];
  rowCount?: number;
  error?: Error;
}

function mockStore(responses: Response[]) {
  const queries: { sql: string; params: readonly unknown[]; source: string }[] =
    [];
  const releases: boolean[] = [];
  const query =
    (source: string): SqlClient['query'] =>
    (sql: string, params: readonly unknown[] = []) => {
      queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params, source });
      const response = responses.shift();
      assert.ok(response, `Unexpected query: ${sql}`);
      if (response.error) return Promise.reject(response.error);
      return Promise.resolve({
        rows: response.rows ?? [],
        rowCount: response.rowCount ?? 0,
      });
    };
  const client: SqlClient = {
    query: query('client'),
    release: (discard) => {
      releases.push(Boolean(discard));
    },
  };
  const pool: SqlPool = {
    query: () => assert.fail('Use a checked-out client for pool queries'),
    connect: () => Promise.resolve(client),
  };
  return {
    store: new PgPaddleStore(pool),
    queries,
    releases,
  };
}

const userId = randomUUID();
const now = new Date('2026-01-01T00:00:00Z');
const projection: SubscriptionProjection = {
  tierId: 'paid_starter',
  environment: 'sandbox',
  customerId: 'ctm_1',
  subscriptionId: 'sub_1',
  providerStatus: 'active',
  paymentId: 'txn_1',
  paidTierId: 'paid_starter',
  paidFrom: now,
  paidThrough: new Date('2026-02-01T00:00:00Z'),
  accessUntil: new Date('2026-02-01T00:00:00Z'),
  cancellationAt: null,
  renewalFailureId: null,
  renewalFailedAt: null,
  reconcileAt: now,
};
const projected: UserSubscription = {
  ...projection,
  userId,
  projectionVersion: 3,
  updatedAt: now,
};

test('subscription reads alias database columns to the domain row and bind the environment', async () => {
  const { store, queries } = mockStore([{ rows: [{ ...projected }] }, {}]);
  assert.deepEqual(
    await store.findSubscriptionByCustomerId('sandbox', 'ctm_1'),
    projected,
  );
  const query = must(queries[0], 'expected subscription query');
  assert.match(
    query.sql,
    /user_id AS "userId".*paid_from AS "paidFrom".*projection_version AS "projectionVersion"/,
  );
  assert.match(query.sql, /WHERE environment = \$1 AND customer_id = \$2$/);
  assert.deepEqual(query.params, ['sandbox', 'ctm_1']);
  assert.equal(await store.getSubscriptionByUserId(userId), null);
});

test('projection binds its version, increments it and synchronizes the user tier in one transaction', async () => {
  const { store, queries, releases } = mockStore([
    {},
    { rows: [{ ...projected }] },
    { rowCount: 1 },
    {},
  ]);
  assert.deepEqual(
    await store.applyProjectedSubscription(userId, 2, projection),
    projected,
  );
  const begin = must(queries[0], 'begin query');
  const update = must(queries[1], 'update query');
  const sync = must(queries[2], 'sync query');
  const commit = must(queries[3], 'commit query');
  assert.equal(begin.sql, 'BEGIN');
  assert.match(
    update.sql,
    /projection_version = projection_version \+ 1.*WHERE user_id = \$1 AND projection_version = \$2/,
  );
  assert.deepEqual(update.params, [userId, 2, ...Object.values(projection)]);
  assert.match(sync.sql, /^UPDATE users SET tier_id = \$2/);
  assert.deepEqual(sync.params, [userId, 'paid_starter']);
  assert.equal(commit.sql, 'COMMIT');
  assert.deepEqual(
    queries.map((query) => query.source),
    Array(4).fill('client'),
  );
  assert.deepEqual(releases, [false]);
});

test('a stale projection skips the user tier write', async () => {
  const { store, queries } = mockStore([{}, {}, {}]);
  assert.equal(
    await store.applyProjectedSubscription(userId, 1, projection),
    null,
  );
  assert.deepEqual(
    queries.map(({ sql }) => sql.split(' ')[0]),
    ['BEGIN', 'UPDATE', 'COMMIT'],
  );
});

test('a projection rolls back and releases the connection if the user tier write fails', async () => {
  const failure = new Error('user update failed');
  const { store, queries, releases } = mockStore([
    {},
    { rows: [{ ...projected }] },
    { error: failure },
    {},
  ]);
  await assert.rejects(
    store.applyProjectedSubscription(userId, 2, projection),
    failure,
  );
  assert.equal(queries.at(-1)?.sql, 'ROLLBACK');
  assert.deepEqual(releases, [false]);
});

test('locked operations share the client and commit only after the callback', async () => {
  const { store, queries } = mockStore([
    {},
    {},
    { rows: [{ ...projected }] },
    { rows: [{ ...projected }] },
    {},
  ]);
  await store.withUserSubscriptionLock(
    userId,
    async (subscription, lockedStore) => {
      assert.deepEqual(subscription, projected);
      assert.deepEqual(
        await lockedStore.getSubscriptionByUserId(userId),
        projected,
      );
      assert.doesNotMatch(must(queries.at(-1), 'last query').sql, /COMMIT/);
    },
  );
  assert.match(must(queries[2], 'lock query').sql, /FOR UPDATE$/);
  assert.equal(queries.at(-1)?.sql, 'COMMIT');
  assert.ok(queries.every(({ source }) => source === 'client'));
});

test('checkout patches preserve omitted fields and bind explicit null and false', async () => {
  const { store, queries } = mockStore([{}]);
  const id = randomUUID();
  assert.equal(
    await store.updateCheckoutIntent(userId, id, {
      customerId: null,
      confirmationPending: false,
    }),
    null,
  );
  const first = must(queries[0], 'update checkout query');
  assert.match(
    first.sql,
    /SET updated_at = now\(\), customer_id = \$3, confirmation_pending = \$4 WHERE/,
  );
  assert.match(
    first.sql,
    /WHERE user_id = \$1 AND id = \$2 AND closed_at IS NULL/,
  );
  assert.deepEqual(first.params, [userId, id, null, false]);
});

test('inbox enqueue reports whether a row was inserted and passes JSON through a bound parameter', async () => {
  const { store, queries } = mockStore([{ rowCount: 1 }, { rowCount: 0 }]);
  const event = {
    environment: 'sandbox' as const,
    eventId: 'evt_1',
    eventType: 'subscription.updated',
    occurredAt: now,
    payload: { data: { id: 'sub_1' } },
    availableAt: now,
  };
  assert.deepEqual(await store.enqueuePaddleEvent(event), { inserted: true });
  assert.deepEqual(await store.enqueuePaddleEvent(event), { inserted: false });
  const first = must(queries[0], 'enqueue query');
  assert.match(first.sql, /ON CONFLICT \(environment, event_id\) DO NOTHING$/);
  assert.deepEqual(first.params, [
    'sandbox',
    'evt_1',
    event.eventType,
    now,
    JSON.stringify(event.payload),
    now,
  ]);
});

test('inbox leases use an atomic lock and token, and mutations report lost ownership', async () => {
  const token = randomUUID();
  const { store, queries } = mockStore([{}, {}, { rowCount: 1 }]);
  await assert.rejects(
    store.leaseDuePaddleEvents(3, token, 0, now),
    RangeError,
  );
  assert.deepEqual(
    await store.leaseDuePaddleEvents(3, token, 5000, now, 'sandbox'),
    [],
  );
  assert.equal(
    await store.markPaddleEventProcessed('live', 'evt_1', token, now),
    false,
  );
  assert.equal(
    await store.releasePaddleEventForRetry('sandbox', 'evt_1', token, now),
    true,
  );

  const lease = must(queries[0], 'lease query');
  const processed = must(queries[1], 'processed query');
  const retry = must(queries[2], 'retry query');
  assert.match(
    lease.sql,
    /processed_at IS NULL AND available_at <= \$1 AND \(lease_until IS NULL OR lease_until <= \$1\)/,
  );
  assert.match(
    lease.sql,
    /FOR UPDATE SKIP LOCKED.*UPDATE paddle_event_inbox.*attempts = inbox.attempts \+ 1/,
  );
  assert.match(lease.sql, /\(\$5::text IS NULL OR environment = \$5\)/);
  assert.deepEqual(lease.params, [
    now,
    3,
    token,
    new Date(now.getTime() + 5000),
    'sandbox',
  ]);
  assert.match(
    processed.sql,
    /WHERE environment = \$1 AND event_id = \$2 AND lease_token = \$3 AND processed_at IS NULL/,
  );
  assert.match(
    retry.sql,
    /WHERE environment = \$1 AND event_id = \$2 AND lease_token = \$3 AND processed_at IS NULL/,
  );
  assert.deepEqual(processed.params, ['live', 'evt_1', token, now]);
  assert.deepEqual(retry.params, ['sandbox', 'evt_1', token, now]);
});
