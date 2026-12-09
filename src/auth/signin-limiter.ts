import { createHmac, randomUUID } from 'node:crypto';

import type { RedisInstance } from '../db/redis.ts';
import { HttpError } from '../http/errors.ts';

export const SIGNIN_KEY_PREFIX = 'scrapy:auth:{signin:v1}';
export const SIGNIN_WINDOW_MS = 5 * 60 * 1000;
export const SIGNIN_ACCOUNT_LIMIT = 10;
export const SIGNIN_IP_LIMIT = 60;
const COMMAND_TIMEOUT_MS = 1_000;

/**
 * Reserve one account slot and one IP slot atomically. Entries older than the
 * window are pruned first, so both sorted sets are true sliding windows.
 */
const RESERVE_SCRIPT = `
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local account_limit = tonumber(ARGV[3])
local ip_limit = tonumber(ARGV[4])
local attempt_id = ARGV[5]
local ttl = tonumber(ARGV[6])
local cutoff = now - window

redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', cutoff)

if redis.call('ZCARD', KEYS[1]) >= account_limit then
  return 0
end
if redis.call('ZCARD', KEYS[2]) >= ip_limit then
  return 0
end

redis.call('ZADD', KEYS[1], now, attempt_id)
redis.call('ZADD', KEYS[2], now, attempt_id)
redis.call('PEXPIRE', KEYS[1], ttl)
redis.call('PEXPIRE', KEYS[2], ttl)
return 1
`;

export interface SignInReservation {
  accountKey: string;
  ipKey: string;
  attemptId: string;
}

export interface SignInLimiterOptions {
  accountLimit?: number;
  ipLimit?: number;
  windowMs?: number;
  timeoutMs?: number;
  now?: () => number;
  createAttemptId?: () => string;
}

export function normalizeSignInEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function signInAccountKey(email: string, keySecret: string): string {
  const digest = createHmac('sha256', keySecret)
    .update(normalizeSignInEmail(email), 'utf8')
    .digest('hex');
  return `${SIGNIN_KEY_PREFIX}:account:${digest}`;
}

export function signInIpKey(ip: string): string {
  return `${SIGNIN_KEY_PREFIX}:ip:${ip}`;
}

/**
 * Sign-in admission. The reservation happens before any user lookup so
 * unknown and known emails cost the same. Every Redis failure is a 503; there
 * is no in-memory fallback.
 */
export class SignInLimiter {
  private readonly redis: RedisInstance;
  private readonly keySecret: string;
  private readonly options: Required<SignInLimiterOptions>;

  constructor(redis: RedisInstance, keySecret: string, options: SignInLimiterOptions = {}) {
    this.redis = redis;
    this.keySecret = keySecret;
    this.options = {
      accountLimit: options.accountLimit ?? SIGNIN_ACCOUNT_LIMIT,
      ipLimit: options.ipLimit ?? SIGNIN_IP_LIMIT,
      windowMs: options.windowMs ?? SIGNIN_WINDOW_MS,
      timeoutMs: options.timeoutMs ?? COMMAND_TIMEOUT_MS,
      now: options.now ?? Date.now,
      createAttemptId: options.createAttemptId ?? randomUUID,
    };
  }

  async reserve(email: string, ip: string): Promise<SignInReservation> {
    if (this.keySecret.length < 32) throw signInUnavailable();

    const accountKey = signInAccountKey(email, this.keySecret);
    const ipKey = signInIpKey(ip);
    const attemptId = this.options.createAttemptId();
    const now = this.options.now();

    let result: unknown;
    try {
      result = await withTimeout(
        this.redis.eval(
          RESERVE_SCRIPT,
          2,
          accountKey,
          ipKey,
          String(now),
          String(this.options.windowMs),
          String(this.options.accountLimit),
          String(this.options.ipLimit),
          attemptId,
          String(this.options.windowMs)
        ),
        this.options.timeoutMs
      );
    } catch {
      throw signInUnavailable();
    }

    if (result !== 1) throw tooManySignInAttempts();
    return { accountKey, ipKey, attemptId };
  }

  /** Successful sign-in frees the account slot; the IP slot always remains. */
  async release(reservation: SignInReservation): Promise<void> {
    try {
      await withTimeout(
        this.redis.zrem(reservation.accountKey, reservation.attemptId),
        this.options.timeoutMs
      );
    } catch {
      // A failed release must never fail an otherwise successful sign-in.
    }
  }
}

export function signInUnavailable(): HttpError {
  return new HttpError(503, 'SERVICE_UNAVAILABLE', 'Sign-in is temporarily unavailable.');
}

export function tooManySignInAttempts(): HttpError {
  return new HttpError(429, 'RATE_LIMIT_EXCEEDED', 'Too many sign-in attempts.');
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Redis command timed out')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
