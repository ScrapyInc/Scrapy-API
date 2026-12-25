import { HttpError } from '../http/errors.ts';

export const BILLING_PERIODS = ['30d', '60d', '90d', 'ytd'] as const;
export type BillingPeriod = (typeof BILLING_PERIODS)[number];
export const DEFAULT_BILLING_PERIOD: BillingPeriod = '30d';

const DAY_MS = 24 * 60 * 60 * 1000;
const ROLLING_DAY_COUNTS: Readonly<
  Record<Exclude<BillingPeriod, 'ytd'>, number>
> = {
  '30d': 30,
  '60d': 60,
  '90d': 90,
};
const ISO_UTC_BASE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
const ISO_FRACTION_PATTERN = /^\d{1,3}$/;

function splitIsoUtcTimestamp(
  value: string,
): { base: string; fraction: string } | null {
  if (!value.endsWith('Z') || value.length < 20) return null;
  const base = value.slice(0, 19);
  if (!ISO_UTC_BASE_PATTERN.test(base)) return null;
  const rest = value.slice(19, -1);
  if (rest === '') return { base, fraction: '' };
  if (!rest.startsWith('.')) return null;
  const fraction = rest.slice(1);
  if (!ISO_FRACTION_PATTERN.test(fraction)) return null;
  return { base, fraction };
}

export interface BillingWindowQuery {
  period?: unknown;
  as_of?: unknown;
}

export interface BillingWindow {
  period: BillingPeriod;
  asOf: Date;
  start: Date;
  end: Date;
}

export function parseBillingWindow(
  query: BillingWindowQuery,
  now: Date,
): BillingWindow {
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
  throw new HttpError(
    400,
    'INVALID_PERIOD',
    'period must be one of 30d, 60d, 90d, ytd',
    [{ path: 'period' }],
  );
}

function isBillingPeriod(value: string): value is BillingPeriod {
  return BILLING_PERIODS.some((period) => period === value);
}

function parseAsOf(value: unknown, now: Date): Date {
  if (value === undefined) return new Date(now.getTime());
  if (typeof value !== 'string') throw invalidAsOf();

  const parts = splitIsoUtcTimestamp(value);
  if (parts === null) throw invalidAsOf();

  const canonical = `${parts.base}.${parts.fraction.padEnd(3, '0')}Z`;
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
