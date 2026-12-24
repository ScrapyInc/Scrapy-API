import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { PlaygroundConfig } from '../config.ts';

const KEY_PREFIX = 'scrapy:playground:v1';
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const TOKEN_TTL_SECONDS = 300;
const TURNSTILE_DUMMY_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';
const UNAVAILABLE = { kind: 'unavailable', retryAfterSeconds: 5 } as const;
const LIMIT_WINDOWS = ['global_minute', 'ip_minute', 'ip_day'] as const;

const RESERVE_SCRIPT = `
local global_count = tonumber(redis.call('GET', KEYS[1]) or '0')
local ip_count = tonumber(redis.call('GET', KEYS[2]) or '0')
local daily_count = redis.call('SCARD', KEYS[3])
if daily_count >= tonumber(ARGV[3]) then return {3, daily_count} end
if global_count >= tonumber(ARGV[1]) then return {1, daily_count} end
if ip_count >= tonumber(ARGV[2]) then return {2, daily_count} end

if redis.call('INCR', KEYS[1]) == 1 then redis.call('EXPIRE', KEYS[1], 120) end
if redis.call('INCR', KEYS[2]) == 1 then redis.call('EXPIRE', KEYS[2], 120) end
if not redis.call('SET', KEYS[4], '1', 'EX', ARGV[6], 'NX') then return {4, daily_count} end
redis.call('SADD', KEYS[3], ARGV[5])
if daily_count == 0 then redis.call('PEXPIREAT', KEYS[3], ARGV[4]) end
return {0, daily_count + 1}
`;

const REFUND_SCRIPT = `
local removed = redis.call('SREM', KEYS[1], ARGV[1])
return {removed, redis.call('SCARD', KEYS[1])}
`;

interface PlaygroundRedis {
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

type PlaygroundLimiterOptions = Pick<
  PlaygroundConfig,
  'globalRequestsPerMinute' | 'ipRequestsPerMinute' | 'ipRequestsPerDay'
> & { useTurnstileTestKey?: boolean; now?: () => number; timeoutMs?: number };

interface PlaygroundQuota {
  dailyLimit: number;
  dailyRemaining: number;
  resetAt: string;
}

export interface PlaygroundReservation {
  readonly dailyKey: string;
  readonly reservationId: string;
}

export type PlaygroundAdmission =
  | ({ kind: 'admitted'; reservation: PlaygroundReservation } & PlaygroundQuota)
  | ({
      kind: 'limited';
      window: (typeof LIMIT_WINDOWS)[number];
      retryAfterSeconds: number;
    } & PlaygroundQuota)
  | ({ kind: 'replay' } & PlaygroundQuota)
  | typeof UNAVAILABLE;

export type PlaygroundRefund =
  | { kind: 'ok'; refunded: boolean; dailyRemaining: number }
  | typeof UNAVAILABLE;

export class PlaygroundLimiter {
  private readonly redis: PlaygroundRedis;
  private readonly secret: string;
  private readonly options: PlaygroundLimiterOptions;

  constructor(
    redis: PlaygroundRedis,
    secret: string,
    options: PlaygroundLimiterOptions,
  ) {
    this.redis = redis;
    this.secret = secret;
    this.options = options;
  }

  async reserve(ip: string, token: string): Promise<PlaygroundAdmission> {
    const now = (this.options.now ?? Date.now)();
    const minute = Math.floor(now / MINUTE_MS);
    const dailyReset = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
    const date = new Date(now).toISOString().slice(0, 10);
    const ipDigest = createHmac('sha256', this.secret).update(ip).digest('hex');
    const dailyKey = `${KEY_PREFIX}:ip:day:${ipDigest}:${date}`;
    const reservationId = randomUUID();
    const tokenKey =
      this.options.useTurnstileTestKey && token === TURNSTILE_DUMMY_TOKEN
        ? `${KEY_PREFIX}:test-token:${reservationId}`
        : `${KEY_PREFIX}:token:${createHash('sha256').update(token).digest('hex')}`;
    const dailyLimit = this.options.ipRequestsPerDay;

    const result = await this.evalWithCount(
      RESERVE_SCRIPT,
      4,
      `${KEY_PREFIX}:global:min:${minute}`,
      `${KEY_PREFIX}:ip:min:${ipDigest}:${minute}`,
      dailyKey,
      tokenKey,
      String(this.options.globalRequestsPerMinute),
      String(this.options.ipRequestsPerMinute),
      String(dailyLimit),
      String(dailyReset + MINUTE_MS),
      reservationId,
      String(TOKEN_TTL_SECONDS),
    );
    if (result === null) return UNAVAILABLE;
    const [status, dailyCount] = result;
    const dailyRemaining = Math.max(0, dailyLimit - dailyCount);
    const dailyQuota = {
      dailyLimit,
      dailyRemaining,
      resetAt: new Date(dailyReset).toISOString(),
    };
    if (status === 0) {
      if (dailyCount < 1 || dailyCount > dailyLimit) return UNAVAILABLE;
      return {
        kind: 'admitted',
        reservation: { dailyKey, reservationId },
        ...dailyQuota,
      };
    }
    if (status === 4) return { kind: 'replay', ...dailyQuota };
    const window = LIMIT_WINDOWS[status - 1];
    if (window === undefined) return UNAVAILABLE;
    const reset = window === 'ip_day' ? dailyReset : (minute + 1) * MINUTE_MS;
    return {
      kind: 'limited',
      window,
      dailyLimit,
      dailyRemaining,
      resetAt: new Date(reset).toISOString(),
      retryAfterSeconds: Math.ceil((reset - now) / 1_000),
    };
  }

  async refund(reservation: PlaygroundReservation): Promise<PlaygroundRefund> {
    const result = await this.evalWithCount(
      REFUND_SCRIPT,
      1,
      reservation.dailyKey,
      reservation.reservationId,
    );
    if (result === null) return UNAVAILABLE;
    const [removed, dailyCount] = result;
    if (removed !== 0 && removed !== 1) return UNAVAILABLE;
    return {
      kind: 'ok',
      refunded: removed === 1,
      dailyRemaining: Math.max(0, this.options.ipRequestsPerDay - dailyCount),
    };
  }

  private async evalWithCount(
    script: string,
    numKeys: number,
    ...args: string[]
  ): Promise<[status: number, dailyCount: number] | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        this.redis.eval(script, numKeys, ...args),
        new Promise<null>((resolve) => {
          timer = setTimeout(
            () => resolve(null),
            this.options.timeoutMs ?? 1_000,
          );
        }),
      ]);
      if (!Array.isArray(result) || result.length !== 2) return null;
      const [status, dailyCount] = result as [unknown, unknown];
      if (typeof status !== 'number' || !Number.isSafeInteger(status))
        return null;
      if (
        typeof dailyCount !== 'number' ||
        !Number.isSafeInteger(dailyCount) ||
        dailyCount < 0
      ) {
        return null;
      }
      return [status, dailyCount];
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
