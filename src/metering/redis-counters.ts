import type { Tier } from '../db/service/types.ts';

export interface CounterPipeline {
  get(key: string): CounterPipeline;
  incr(key: string): CounterPipeline;
  decr(key: string): CounterPipeline;
  expire(key: string, seconds: number): CounterPipeline;
  exec(): Promise<[error: Error | null, result: unknown][] | null>;
}

export interface MeteringRedis {
  pipeline(): CounterPipeline;
}

export interface CounterValues {
  dailyCount: number;
  monthlyCount: number;
}

export function getDailyCounterKey(
  userId: string,
  date: Date = new Date(),
): string {
  return `metering:daily:user:${userId}:${date.toISOString().slice(0, 10)}`;
}

export function getMonthlyCounterKey(
  userId: string,
  date: Date = new Date(),
): string {
  return `metering:monthly:user:${userId}:${date.toISOString().slice(0, 7)}`;
}

export function getNextDailyReset(date: Date = new Date()): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1),
  );
}

export function getNextMonthlyReset(date: Date = new Date()): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

export function getDailyTtl(date: Date = new Date()): number {
  return Math.max(
    1,
    Math.ceil((getNextDailyReset(date).getTime() - date.getTime()) / 1000),
  );
}

export function getMonthlyTtl(date: Date = new Date()): number {
  return Math.max(
    1,
    Math.ceil((getNextMonthlyReset(date).getTime() - date.getTime()) / 1000),
  );
}

export function getSecondsUntilReset(
  tier: Pick<Tier, 'dailySearchCap' | 'monthlySearchCap'>,
  date: Date = new Date(),
): number {
  const resets: number[] = [];
  if (tier.dailySearchCap !== null)
    resets.push(getNextDailyReset(date).getTime());
  if (tier.monthlySearchCap !== null)
    resets.push(getNextMonthlyReset(date).getTime());
  if (resets.length === 0) return 1;
  return Math.max(1, Math.ceil((Math.min(...resets) - date.getTime()) / 1000));
}

export function getEndOfDay(date: Date = new Date()): string {
  const end = new Date(date);
  end.setUTCHours(23, 59, 59, 999);
  return end.toISOString();
}

export function getEndOfMonth(date: Date = new Date()): string {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0, 23, 59, 59, 999),
  ).toISOString();
}

function parseCounterReply(
  entry: [error: Error | null, result: unknown] | undefined,
): number {
  const value = entry?.[1];
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    return Number(value);
  }
  return 0;
}

export async function incrementCounters(
  redis: MeteringRedis,
  userId: string,
  tier: Tier,
  date: Date = new Date(),
): Promise<CounterValues> {
  const hasDaily = tier.dailySearchCap !== null;
  const hasMonthly = tier.monthlySearchCap !== null;
  const pipeline = redis.pipeline();

  if (hasDaily) {
    const key = getDailyCounterKey(userId, date);
    pipeline.incr(key);
    pipeline.expire(key, getDailyTtl(date));
  }
  if (hasMonthly) {
    const key = getMonthlyCounterKey(userId, date);
    pipeline.incr(key);
    pipeline.expire(key, getMonthlyTtl(date));
  }

  const results = await pipeline.exec();
  let index = 0;
  let dailyCount = 0;
  if (hasDaily) {
    dailyCount = parseCounterReply(results?.[index]);
    index += 2;
  }
  const monthlyCount = hasMonthly ? parseCounterReply(results?.[index]) : 0;
  return { dailyCount, monthlyCount };
}

export async function decrementCounters(
  redis: MeteringRedis,
  userId: string,
  tier: Tier,
  date: Date = new Date(),
): Promise<CounterValues> {
  const hasDaily = tier.dailySearchCap !== null;
  const hasMonthly = tier.monthlySearchCap !== null;
  const pipeline = redis.pipeline();

  if (hasDaily) pipeline.decr(getDailyCounterKey(userId, date));
  if (hasMonthly) pipeline.decr(getMonthlyCounterKey(userId, date));

  const results = await pipeline.exec();
  let index = 0;
  let dailyCount = 0;
  if (hasDaily) {
    dailyCount = parseCounterReply(results?.[index]);
    index += 1;
  }
  const monthlyCount = hasMonthly ? parseCounterReply(results?.[index]) : 0;
  return { dailyCount, monthlyCount };
}

export async function getCounters(
  redis: MeteringRedis,
  userId: string,
  tier: Tier,
  date: Date = new Date(),
): Promise<CounterValues> {
  const hasDaily = tier.dailySearchCap !== null;
  const hasMonthly = tier.monthlySearchCap !== null;
  const pipeline = redis.pipeline();

  if (hasDaily) pipeline.get(getDailyCounterKey(userId, date));
  if (hasMonthly) pipeline.get(getMonthlyCounterKey(userId, date));

  const results = await pipeline.exec();
  let index = 0;
  let dailyCount = 0;
  if (hasDaily) {
    dailyCount = parseCounterReply(results?.[index]);
    index += 1;
  }
  const monthlyCount = hasMonthly ? parseCounterReply(results?.[index]) : 0;
  return { dailyCount, monthlyCount };
}
