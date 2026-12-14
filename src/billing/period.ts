import { HttpError } from '../http/errors.ts';

export const BILLING_PERIODS = ['30d', '60d', '90d', 'ytd'] as const;
export type BillingPeriod = (typeof BILLING_PERIODS)[number];
export const DEFAULT_BILLING_PERIOD: BillingPeriod = '30d';

const DAY_MS = 24 * 60 * 60 * 1000;
const ROLLING_DAY_COUNTS: Readonly<Record<Exclude<BillingPeriod, 'ytd'>, number>> = {
  '30d': 30,
  '60d': 60,
  '90d': 90,
};
const ISO_UTC_TIMESTAMP_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/;

export interface BillingWindowQuery {
  period?: unknown;
  as_of?: unknown;
}

export interface BillingWindow {
  period: BillingPeriod;
  /** Server time that established the window, echoed to clients as ISO UTC. */
  asOf: Date;
  /** Inclusive lower bound for every aggregate, count, and page query. */
  start: Date;
  /** Exclusive upper bound for every aggregate, count, and page query. */
  end: Date;
}

/**
 * Resolves the UTC window shared by billing summary and history reads.
 *
 * Rolling periods cover exactly 30, 60, or 90 elapsed UTC days ending at
 * `as_of`. Year to date begins at midnight UTC on January 1 of the UTC year
 * containing `as_of`. Every query uses the inclusive `start` and exclusive
 * `end` bounds.
 */
export function parseBillingWindow(query: BillingWindowQuery, now: Date): BillingWindow {
  const period = parseBillingPeriod(query.period);
  const asOf = parseAsOf(query.as_of, now);
  return {
    period,
    asOf,
    start: windowStart(period, asOf),
    end: new Date(asOf.getTime()),
  };
}

function parseBillingPeriod(value: unknown): BillingPeriod {
  if (value === undefined) return DEFAULT_BILLING_PERIOD;
  if (typeof value === 'string' && isBillingPeriod(value)) return value;
  throw new HttpError(400, 'INVALID_PERIOD', 'period must be one of 30d, 60d, 90d, ytd', [
    { path: 'period' },
  ]);
}

function isBillingPeriod(value: string): value is BillingPeriod {
  return BILLING_PERIODS.some((period) => period === value);
}

function parseAsOf(value: unknown, now: Date): Date {
  if (value === undefined) return new Date(now.getTime());
  if (typeof value !== 'string') throw invalidAsOf();

  const match = ISO_UTC_TIMESTAMP_PATTERN.exec(value);
  if (!match) throw invalidAsOf();

  const base = match[1];
  const fraction = match[2] ?? '';
  if (base === undefined) throw invalidAsOf();

  const canonical = `${base}.${fraction.padEnd(3, '0')}Z`;
  const asOf = new Date(canonical);
  if (Number.isNaN(asOf.getTime()) || asOf.toISOString() !== canonical) {
    throw invalidAsOf();
  }
  if (asOf.getTime() > now.getTime()) throw invalidAsOf();
  return asOf;
}

function invalidAsOf(): HttpError {
  return new HttpError(
    400,
    'INVALID_AS_OF',
    'as_of must be an ISO UTC timestamp at or before server time',
    [{ path: 'as_of' }],
  );
}

function windowStart(period: BillingPeriod, asOf: Date): Date {
  if (period === 'ytd') {
    return new Date(Date.UTC(asOf.getUTCFullYear(), 0, 1));
  }
  return new Date(asOf.getTime() - ROLLING_DAY_COUNTS[period] * DAY_MS);
}
