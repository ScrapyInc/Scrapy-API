import type { RedisInstance } from '../db/redis.ts';
import type { Tier } from '../db/service/types.ts';
import {
  getNextDailyReset,
  getNextMonthlyReset,
  getSecondsUntilReset,
  incrementCounters,
  type CounterValues,
} from './redis-counters.ts';

export type MeteringErrorCode = 'TIER_CAP_EXCEEDED' | 'INSUFFICIENT_CREDITS';

export interface CounterCheckResult extends CounterValues {
  allowed: boolean;
  errorCode?: MeteringErrorCode;
  retryAfterSeconds?: number;
  tierCapRemaining: number;
  tierResetAt: string;
}

export interface CreditCheckResult {
  allowed: boolean;
  creditsRemaining: number;
  errorCode?: MeteringErrorCode;
}

export interface CounterCheckConfig {
  redis: RedisInstance;
  apiKeyId: string;
  tier: Tier;
  now?: () => Date;
}

/** Credits charged for one successful request. */
export function calculateCost(endpoint: string, queryCount: number, tier: Tier): number {
  if (endpoint === '/v1/search/batch') {
    return tier.creditPerBatchQuery * queryCount;
  }
  if (endpoint === '/v1/search' || endpoint === '/v1/chains' || endpoint.startsWith('/v1/refreshes')) {
    return tier.creditPerSearch;
  }
  return 0;
}

/** Next boundary at which the applicable window resets. */
export function getResetAt(tier: Tier, date: Date = new Date()): Date {
  return tier.dailySearchCap !== null
    ? getNextDailyReset(date)
    : getNextMonthlyReset(date);
}

export function getTierCapRemaining(counters: CounterValues, tier: Tier): number {
  if (tier.dailySearchCap !== null) {
    return Math.max(0, tier.dailySearchCap - counters.dailyCount);
  }
  if (tier.monthlySearchCap !== null) {
    return Math.max(0, tier.monthlySearchCap - counters.monthlyCount);
  }
  return -1;
}

/**
 * A counter holds successful calls plus in-flight reservations. Because the
 * counter is incremented before this check, the cap is exceeded only above the
 * limit; failed requests return their reservation with `decrementCounters`.
 */
export function isTierCapExceeded(
  dailyCount: number,
  monthlyCount: number,
  tier: Tier,
  date: Date = new Date()
): { exceeded: boolean; capType: 'daily' | 'monthly' | null; retryAfterSeconds: number } {
  if (tier.dailySearchCap !== null && dailyCount > tier.dailySearchCap) {
    return {
      exceeded: true,
      capType: 'daily',
      retryAfterSeconds: getSecondsUntilReset(tier, date),
    };
  }
  if (tier.monthlySearchCap !== null && monthlyCount > tier.monthlySearchCap) {
    return {
      exceeded: true,
      capType: 'monthly',
      retryAfterSeconds: getSecondsUntilReset(tier, date),
    };
  }
  return { exceeded: false, capType: null, retryAfterSeconds: 0 };
}

export function isCreditSufficient(balance: number, cost: number): boolean {
  return balance >= cost;
}

/** Increments the counters first, then decides whether the attempt is admitted. */
export async function checkAndIncrementCounters(config: CounterCheckConfig): Promise<CounterCheckResult> {
  const now = config.now?.() ?? new Date();
  const counters = await incrementCounters(config.redis, config.apiKeyId, config.tier, now);
  const cap = isTierCapExceeded(counters.dailyCount, counters.monthlyCount, config.tier, now);
  const tierCapRemaining = cap.exceeded ? 0 : getTierCapRemaining(counters, config.tier);

  return {
    allowed: !cap.exceeded,
    ...(cap.exceeded
      ? {
        errorCode: 'TIER_CAP_EXCEEDED' as const,
        retryAfterSeconds: cap.retryAfterSeconds,
      }
      : {}),
    tierCapRemaining,
    tierResetAt: getResetAt(config.tier, now).toISOString(),
    ...counters,
  };
}

export function checkCredits(balance: number, cost: number): CreditCheckResult {
  if (!isCreditSufficient(balance, cost)) {
    return { allowed: false, creditsRemaining: 0, errorCode: 'INSUFFICIENT_CREDITS' };
  }
  return { allowed: true, creditsRemaining: balance - cost };
}
