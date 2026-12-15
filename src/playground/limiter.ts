import { createHmac, randomUUID } from 'node:crypto';
import type { PlaygroundConfig } from '../config.ts';

const KEY_PREFIX = 'scrapy:playground:v1';
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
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
redis.call('SADD', KEYS[3], ARGV[5])
if daily_count == 0 then redis.call('PEXPIREAT', KEYS[3], ARGV[4]) end
return {0, daily_count + 1}
`;

interface PlaygroundRedis {
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

type PlaygroundLimiterOptions = Pick<
  PlaygroundConfig,
  'globalRequestsPerMinute' | 'ipRequestsPerMinute' | 'ipRequestsPerDay'
> & { now?: () => number; timeoutMs?: number };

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
  | ({ kind: 'limited'; window: (typeof LIMIT_WINDOWS)[number]; retryAfterSeconds: number } & PlaygroundQuota)
  | typeof UNAVAILABLE;

export class PlaygroundLimiter {
  private readonly redis: PlaygroundRedis;
  private readonly secret: string;
  private readonly options: PlaygroundLimiterOptions;

  constructor(redis: PlaygroundRedis, secret: string, options: PlaygroundLimiterOptions) {
    this.redis = redis;
    this.secret = secret;
    this.options = options;
  }

  async reserve(ip: string): Promise<PlaygroundAdmission> {
    const now = (this.options.now ?? Date.now)();
    const minute = Math.floor(now / MINUTE_MS);
    const dailyReset = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
    const date = new Date(now).toISOString().slice(0, 10);
    const ipDigest = createHmac('sha256', this.secret).update(ip).digest('hex');
    const dailyKey = `${KEY_PREFIX}:ip:day:${ipDigest}:${date}`;
    const reservationId = randomUUID();
    const dailyLimit = this.options.ipRequestsPerDay;

    const result = await this.eval(
      RESERVE_SCRIPT,
      3,
      `${KEY_PREFIX}:global:min:${minute}`,
      `${KEY_PREFIX}:ip:min:${ipDigest}:${minute}`,
      dailyKey,
      String(this.options.globalRequestsPerMinute),
      String(this.options.ipRequestsPerMinute),
      String(dailyLimit),
      String(dailyReset + MINUTE_MS),
      reservationId,
    );
    if (!Array.isArray(result) || result.length !== 2) return UNAVAILABLE;
    const [status, dailyCount] = result as [unknown, unknown];
    if (typeof dailyCount !== 'number' || !Number.isSafeInteger(dailyCount) || dailyCount < 0) {
      return UNAVAILABLE;
    }

    const dailyRemaining = Math.max(0, dailyLimit - dailyCount);
    if (status === 0) {
      return {
        kind: 'admitted',
        reservation: { dailyKey, reservationId },
        dailyLimit,
        dailyRemaining,
        resetAt: new Date(dailyReset).toISOString(),
      };
    }
    if (typeof status !== 'number') return UNAVAILABLE;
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

  private async eval(script: string, numKeys: number, ...args: string[]): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.redis.eval(script, numKeys, ...args),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), this.options.timeoutMs ?? 1_000);
        }),
      ]);
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
