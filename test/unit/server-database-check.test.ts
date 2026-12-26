import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { checkDatabase } from '../../src/server.ts';

const connectionTimeout = new Error(
  'Connection terminated due to connection timeout',
);

function captureLogs() {
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'info',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();
  return { logger, records: transport.records };
}

test('the service database startup check recovers from an initial connection timeout', async () => {
  const { logger, records } = captureLogs();
  const query = test.mock.fn((sql: string) => {
    assert.equal(sql, 'SELECT 1');
    return Promise.resolve({ rows: [], rowCount: 1 });
  });
  const release = test.mock.fn();
  const connect = test.mock.fn(() => Promise.resolve({ query, release }));
  connect.mock.mockImplementationOnce(() => Promise.reject(connectionTimeout));

  const ready = await checkDatabase(logger, { connect }, 'service', {
    retryConnectTimeout: true,
  });

  assert.equal(ready, true);
  assert.equal(connect.mock.callCount(), 2);
  assert.equal(query.mock.callCount(), 1);
  assert.equal(release.mock.callCount(), 1);
  assert.equal(records.length, 1);
  const [record] = records;
  assert.ok(record);
  assert.equal(record.message, 'Database check failed');
  assert.equal(record.meta.database, 'service');
  assert.equal(record.meta.errorKind, 'connect_timeout');
  assert.equal(record.meta.phase, 'connect');
  assert.equal(record.meta.willRetry, true);
});

test('service startup retries a persistent timeout only once and readiness checks once', async () => {
  const { logger, records } = captureLogs();
  const connect = test.mock.fn(() => Promise.reject(connectionTimeout));
  const pool = { connect };

  assert.equal(
    await checkDatabase(logger, pool, 'service', { retryConnectTimeout: true }),
    false,
  );
  assert.equal(connect.mock.callCount(), 2);

  assert.equal(await checkDatabase(logger, pool, 'service'), false);
  assert.equal(connect.mock.callCount(), 3);
  assert.deepEqual(
    records.map(({ meta }) => meta.willRetry),
    [true, false, false],
  );
});

test('a service database authentication failure is logged safely and fails without a retry', async () => {
  const { logger, records } = captureLogs();
  const authError = Object.assign(new Error('private authentication detail'), {
    code: '28P01',
  });
  const connect = test.mock.fn(() => Promise.reject(authError));

  assert.equal(
    await checkDatabase(logger, { connect }, 'service', {
      retryConnectTimeout: true,
    }),
    false,
  );
  assert.equal(connect.mock.callCount(), 1);
  const [record] = records;
  assert.ok(record);
  assert.equal(record.meta.databaseCode, '28P01');
  assert.equal(record.meta.willRetry, false);
  assert.doesNotMatch(JSON.stringify(records), /private authentication detail/);
});
