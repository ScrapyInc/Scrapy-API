import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConcurrencyGate } from '../../src/db/limiter.ts';
import { readDatabaseErrorMeta } from '../../src/db/pool.ts';
import { HttpError } from '../../src/http/errors.ts';

function isBusy(error: unknown, kind: 'concurrency_limit' | 'queue_timeout') {
  assert.ok(error instanceof HttpError);
  assert.equal(error.statusCode, 503);
  assert.equal(error.code, 'UNAVAILABLE');
  assert.equal(error.message, 'Database busy');
  assert.equal(error.retryAfterSeconds, 4);
  assert.equal(readDatabaseErrorMeta(error)?.errorKind, kind);
  return true;
}

test('a 15-call burst caps parallel work at four and sheds the last seven immediately', async () => {
  const gate = createConcurrencyGate({
    maxConcurrency: 4,
    maxQueue: 4,
    queueTimeoutMs: 200,
    retryAfterMs: 3_500,
  });
  const release = Promise.withResolvers<undefined>();
  const order: number[] = [];
  let active = 0;
  let peak = 0;
  const requests = Array.from({ length: 15 }, (_, index) =>
    gate.run(async () => {
      order.push(index);
      peak = Math.max(peak, ++active);
      try {
        await release.promise;
        if (index === 0) throw new Error('task failed');
      } finally {
        active--;
      }
    }),
  );
  const admitted = Promise.allSettled(requests.slice(0, 8));
  const started = performance.now();
  try {
    await Promise.all(
      requests
        .slice(8)
        .map((request) =>
          assert.rejects(request, (error: unknown) =>
            isBusy(error, 'concurrency_limit'),
          ),
        ),
    );
    assert.ok(performance.now() - started < 50);
    assert.deepEqual(order, [0, 1, 2, 3]);
  } finally {
    release.resolve(undefined);
  }
  const results = await admitted;
  assert.equal(
    results.filter(({ status }) => status === 'fulfilled').length,
    7,
  );
  assert.equal(peak, 4);
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(await gate.run(() => Promise.resolve('reused')), 'reused');
});

test('continuations bypass a full queue and run ahead of FIFO normal waiters', async () => {
  const gate = createConcurrencyGate({
    maxConcurrency: 1,
    maxQueue: 2,
    queueTimeoutMs: 200,
    retryAfterMs: 3_000,
  });
  const release = Promise.withResolvers<undefined>();
  const active = gate.run(() => release.promise);
  const order: string[] = [];
  const record = (label: string) => () => {
    order.push(label);
    return Promise.resolve();
  };
  const waiters = [
    gate.run(record('normal 1')),
    gate.run(record('normal 2')),
    gate.run(record('continuation 1'), { priority: 'continuation' }),
    gate.run(record('continuation 2'), { priority: 'continuation' }),
  ];
  release.resolve(undefined);
  await Promise.all([active, ...waiters]);
  assert.deepEqual(order, [
    'continuation 1',
    'continuation 2',
    'normal 1',
    'normal 2',
  ]);
});

test('timed-out waiters in both queues are removed without consuming capacity', async () => {
  const gate = createConcurrencyGate({
    maxConcurrency: 1,
    maxQueue: 1,
    queueTimeoutMs: 15,
    retryAfterMs: 3_500,
  });
  const release = Promise.withResolvers<undefined>();
  const active = gate.run(() => release.promise);
  const queued = test.mock.fn(() => Promise.resolve());
  try {
    await Promise.all([
      assert.rejects(gate.run(queued), (error: unknown) =>
        isBusy(error, 'queue_timeout'),
      ),
      assert.rejects(
        gate.run(queued, { priority: 'continuation' }),
        (error: unknown) => isBusy(error, 'queue_timeout'),
      ),
    ]);
  } finally {
    release.resolve(undefined);
  }
  await active;
  assert.equal(queued.mock.callCount(), 0);
  assert.equal(await gate.run(() => Promise.resolve('reused')), 'reused');
});
