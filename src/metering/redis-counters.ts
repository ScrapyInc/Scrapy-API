import type { RedisInstance } from '../db/redis.ts';
import type { Tier } from '../db/service/types.ts';

export interface CounterValues {
  dailyCount: number;
  monthlyCount: number;
}

export function getDailyCounterKey(apiKeyId: string, date: Date = new Date()): string {
  return `metering:daily:${apiKeyId}:${date.toISOString().slice(0, 10)}`;
}

export function getMonthlyCounterKey(apiKeyId: string, date: Date = new Date()): string {
  return `metering:monthly:${apiKeyId}:${date.toISOString().slice(0, 7)}`;
}

export function getNextDailyReset(date: Date = new Date()): Date {
  return new Date(Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() + 1,
  ));
}

export function getNextMonthlyReset(date: Date = new Date()): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

export function getDailyTtl(date: Date = new Date()): number {
  return Math.max(1, Math.ceil((getNextDailyReset(date).getTime() - date.getTime()) / 1000));
}

export function getMonthlyTtl(date: Date = new Date()): number {
  return Math.max(1, Math.ceil((getNextMonthlyReset(date).getTime() - date.getTime()) / 1000));
}

export function getSecondsUntilReset(
  tier: Pick<Tier, 'dailySearchCap' | 'monthlySearchCap'>,
  date: Date = new Date()
): number {
  const resets: number[] = [];
  if (tier.dailySearchCap !== null) resets.push(getNextDailyReset(date).getTime());
  if (tier.monthlySearchCap !== null) resets.push(getNextMonthlyReset(date).getTime());
  if (resets.length === 0) return 1;
  return Math.max(1, Math.ceil((Math.min(...resets) - date.getTime()) / 1000));
}

/** Legacy header value for the end of the current UTC day. */
export function getEndOfDay(date: Date = new Date()): string {
  const end = new Date(date);
  end.setUTCHours(23, 59, 59, 999);
  return end.toISOString();
}

/** Legacy header value for the end of the current UTC month. */
export function getEndOfMonth(date: Date = new Date()): string {
  return new Date(Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    0,
    23,
    59,
    59,
    999,
  )).toISOString();
}

/**
 * Atomically increments the active window counters and refreshes their TTLs.
 * Runs before the cap decision so concurrent callers cannot both pass a cap.
 * A failed request releases its increment with `decrementCounters`.
 */
export async function incrementCounters(
  redis: RedisInstance,
  apiKeyId: string,
  tier: Tier,
  date: Date = new Date()
): Promise<CounterValues> {
  const hasDaily = tier.dailySearchCap !== null;
  const hasMonthly = tier.monthlySearchCap !== null;
  const pipeline = redis.pipeline();

  if (hasDaily) {
    const key = getDailyCounterKey(apiKeyId, date);
    pipeline.incr(key);
    pipeline.expire(key, getDailyTtl(date));
  }
  if (hasMonthly) {
    const key = getMonthlyCounterKey(apiKeyId, date);
    pipeline.incr(key);
    pipeline.expire(key, getMonthlyTtl(date));
  }

  const results = await pipeline.exec();
  let index = 0;
  const dailyCount = hasDaily ? Number(results?.[index++]?.[1] ?? 0) : 0;
  const monthlyCount = hasMonthly ? Number(results?.[index]?.[1] ?? 0) : 0;
  return { dailyCount, monthlyCount };
}

/**
 * Releases an increment reserved by `incrementCounters` after the request has
 * settled unsuccessfully. Decrements the same windows the reservation touched,
 * using the same date so a failure that crosses a window boundary still lands
 * in the original bucket.
 */
export async function decrementCounters(
  redis: RedisInstance,
  apiKeyId: string,
  tier: Tier,
  date: Date = new Date()
): Promise<CounterValues> {
  const hasDaily = tier.dailySearchCap !== null;
  const hasMonthly = tier.monthlySearchCap !== null;
  const pipeline = redis.pipeline();

  if (hasDaily) pipeline.decr(getDailyCounterKey(apiKeyId, date));
  if (hasMonthly) pipeline.decr(getMonthlyCounterKey(apiKeyId, date));

  const results = await pipeline.exec();
  let index = 0;
  const dailyCount = hasDaily ? Number(results?.[index++]?.[1] ?? 0) : 0;
  const monthlyCount = hasMonthly ? Number(results?.[index]?.[1] ?? 0) : 0;
  return { dailyCount, monthlyCount };
}

/** Reads counters without incrementing them. */
export async function getCounters(
  redis: RedisInstance,
  apiKeyId: string,
  tier: Tier,
  date: Date = new Date()
): Promise<CounterValues> {
  const hasDaily = tier.dailySearchCap !== null;
  const hasMonthly = tier.monthlySearchCap !== null;
  const pipeline = redis.pipeline();

  if (hasDaily) pipeline.get(getDailyCounterKey(apiKeyId, date));
  if (hasMonthly) pipeline.get(getMonthlyCounterKey(apiKeyId, date));

  const results = await pipeline.exec();
  let index = 0;
  const dailyCount = hasDaily ? Number(results?.[index++]?.[1] ?? 0) : 0;
  const monthlyCount = hasMonthly ? Number(results?.[index]?.[1] ?? 0) : 0;
  return { dailyCount, monthlyCount };
}
