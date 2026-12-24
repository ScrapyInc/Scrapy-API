import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BILLING_PERIODS,
  type BillingWindow,
  DEFAULT_BILLING_PERIOD,
  parseBillingWindow,
} from '../../../src/billing/period.ts';
import { HttpError } from '../../../src/http/errors.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-04-10T12:34:56.789Z');

function expectBillingError(code: string, path: string) {
  return (error: unknown) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, code);
    assert.deepEqual(error.details, [{ path }]);
    return true;
  };
}

function isInWindow(window: BillingWindow, instant: Date): boolean {
  return (
    instant.getTime() >= window.start.getTime() &&
    instant.getTime() < window.end.getTime()
  );
}

test('defaults to the last 30 days ending at the supplied server time', () => {
  const window = parseBillingWindow({}, NOW);

  assert.equal(window.period, DEFAULT_BILLING_PERIOD);
  assert.equal(window.asOf.getTime(), NOW.getTime());
  assert.equal(window.start.toISOString(), '2026-03-11T12:34:56.789Z');
  assert.equal(window.end.toISOString(), NOW.toISOString());
});

test('accepts every period token and ends each window at as_of', () => {
  for (const period of BILLING_PERIODS) {
    const window = parseBillingWindow(
      { period, as_of: NOW.toISOString() },
      NOW,
    );

    assert.equal(window.period, period);
    assert.equal(window.end.getTime(), NOW.getTime());
    assert.ok(window.start.getTime() < window.end.getTime());
  }
});

test('computes exact 60- and 90-day rolling windows from as_of', () => {
  const sixtyDays = parseBillingWindow(
    { period: '60d', as_of: NOW.toISOString() },
    NOW,
  );
  const ninetyDays = parseBillingWindow(
    { period: '90d', as_of: NOW.toISOString() },
    NOW,
  );

  assert.equal(sixtyDays.start.toISOString(), '2026-02-09T12:34:56.789Z');
  assert.equal(ninetyDays.start.toISOString(), '2026-01-10T12:34:56.789Z');
  assert.equal(
    sixtyDays.end.getTime() - sixtyDays.start.getTime(),
    60 * DAY_MS,
  );
  assert.equal(
    ninetyDays.end.getTime() - ninetyDays.start.getTime(),
    90 * DAY_MS,
  );
});

test('starts year to date at midnight UTC on January 1', () => {
  const window = parseBillingWindow(
    { period: 'ytd', as_of: NOW.toISOString() },
    NOW,
  );

  assert.equal(window.start.toISOString(), '2026-01-01T00:00:00.000Z');
  assert.equal(window.end.toISOString(), NOW.toISOString());
});

test('moves the UTC year boundary for year to date', () => {
  const lastInstantOfYear = parseBillingWindow(
    { period: 'ytd', as_of: '2025-12-31T23:59:59.999Z' },
    NOW,
  );
  const firstInstantOfYear = parseBillingWindow(
    { period: 'ytd', as_of: '2026-01-01T00:00:00.000Z' },
    NOW,
  );

  assert.equal(
    lastInstantOfYear.start.toISOString(),
    '2025-01-01T00:00:00.000Z',
  );
  assert.equal(
    firstInstantOfYear.start.toISOString(),
    '2026-01-01T00:00:00.000Z',
  );
  assert.equal(
    firstInstantOfYear.start.getTime(),
    firstInstantOfYear.end.getTime(),
  );
});

test('crosses a leap day without drifting the rolling window', () => {
  const window = parseBillingWindow(
    { period: '60d', as_of: '2024-03-31T00:00:00.000Z' },
    NOW,
  );

  assert.equal(window.start.toISOString(), '2024-01-31T00:00:00.000Z');
  assert.equal(window.end.getTime() - window.start.getTime(), 60 * DAY_MS);
});

test('uses the supplied as_of rather than server time for the window start', () => {
  const window = parseBillingWindow(
    { period: '30d', as_of: '2026-03-01T00:00:00.000Z' },
    NOW,
  );

  assert.equal(window.asOf.toISOString(), '2026-03-01T00:00:00.000Z');
  assert.equal(window.start.toISOString(), '2026-01-30T00:00:00.000Z');
});

test('uses an inclusive start and an exclusive end', () => {
  const window = parseBillingWindow(
    { period: '30d', as_of: NOW.toISOString() },
    NOW,
  );

  assert.equal(isInWindow(window, window.start), true);
  assert.equal(isInWindow(window, new Date(window.end.getTime() - 1)), true);
  assert.equal(isInWindow(window, window.end), false);
});

test('accepts an as_of equal to server time', () => {
  const window = parseBillingWindow({ as_of: NOW.toISOString() }, NOW);

  assert.equal(window.asOf.getTime(), NOW.getTime());
  assert.equal(window.end.getTime(), NOW.getTime());
});

test('normalizes valid UTC timestamps to an ISO UTC cutoff', () => {
  const noFraction = parseBillingWindow({ as_of: '2026-04-01T00:00:00Z' }, NOW);
  const tenths = parseBillingWindow({ as_of: '2026-04-01T00:00:00.1Z' }, NOW);
  const hundredths = parseBillingWindow(
    { as_of: '2026-04-01T00:00:00.12Z' },
    NOW,
  );
  const milliseconds = parseBillingWindow(
    { as_of: '2026-04-01T00:00:00.123Z' },
    NOW,
  );

  assert.equal(noFraction.asOf.toISOString(), '2026-04-01T00:00:00.000Z');
  assert.equal(tenths.asOf.toISOString(), '2026-04-01T00:00:00.100Z');
  assert.equal(hundredths.asOf.toISOString(), '2026-04-01T00:00:00.120Z');
  assert.equal(milliseconds.asOf.toISOString(), '2026-04-01T00:00:00.123Z');
});

test('round-trips the echoed cutoff into the same window', () => {
  const first = parseBillingWindow({ period: 'ytd' }, NOW);
  const second = parseBillingWindow(
    { period: 'ytd', as_of: first.asOf.toISOString() },
    NOW,
  );

  assert.deepEqual(second, first);
});

test('rejects a cutoff after server time', () => {
  const future = new Date(NOW.getTime() + 1).toISOString();

  assert.throws(
    () => parseBillingWindow({ as_of: future }, NOW),
    expectBillingError('INVALID_AS_OF', 'as_of'),
  );
});

test('rejects invalid as_of timestamps with the standard 400 error', () => {
  const invalidTimestamps: unknown[] = [
    '',
    'not-a-timestamp',
    '2026-02-30T00:00:00.000Z',
    '2026-13-01T00:00:00.000Z',
    '2026-04-01T24:00:00.000Z',
    '2026-04-01T00:00:00.1234Z',
    '2026-04-01T00:00:00',
    '2026-04-01 00:00:00.000Z',
    ' 2026-04-01T00:00:00.000Z',
    null,
    0,
    true,
    [],
    ['2026-04-01T00:00:00.000Z'],
    {},
  ];

  for (const asOf of invalidTimestamps) {
    assert.throws(
      () => parseBillingWindow({ as_of: asOf }, NOW),
      expectBillingError('INVALID_AS_OF', 'as_of'),
      `expected as_of ${String(asOf)} to be rejected`,
    );
  }
});

test('rejects unsupported period tokens with the standard 400 error', () => {
  const invalidPeriods: unknown[] = [
    '',
    '7d',
    '30',
    '30D',
    'YTD',
    ' 30d',
    '30d ',
    null,
    0,
    false,
    [],
    ['30d'],
    {},
  ];

  for (const period of invalidPeriods) {
    assert.throws(
      () => parseBillingWindow({ period }, NOW),
      expectBillingError('INVALID_PERIOD', 'period'),
      `expected period ${String(period)} to be rejected`,
    );
  }
});
