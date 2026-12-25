import { z } from 'zod';

import { HttpError } from '../http/errors.ts';

export interface CredentialWriteRedis {
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

const CREDENTIAL_WRITE_KEY_PREFIX = 'scrapy:auth:{write:v1}:ip:';
export const CREDENTIAL_WRITE_LIMIT = 12;
const CREDENTIAL_WRITE_WINDOW_MS = 60 * 1000;
const COMMAND_TIMEOUT_MS = 1_000;
const TakeReplySchema = z.number().int();

const TAKE_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
if count > tonumber(ARGV[2]) then
  return 0
end
return 1
`;

export interface CredentialWriteLimiterOptions {
  limit?: number;
  windowMs?: number;
  timeoutMs?: number;
}

export function credentialWriteKey(ip: string): string {
  return `${CREDENTIAL_WRITE_KEY_PREFIX}${ip}`;
}

export class CredentialWriteLimiter {
  private readonly redis: CredentialWriteRedis;
  private readonly options: Required<CredentialWriteLimiterOptions>;

  constructor(
    redis: CredentialWriteRedis,
    options: CredentialWriteLimiterOptions = {},
  ) {
    this.redis = redis;
    this.options = {
      limit: options.limit ?? CREDENTIAL_WRITE_LIMIT,
      windowMs: options.windowMs ?? CREDENTIAL_WRITE_WINDOW_MS,
      timeoutMs: options.timeoutMs ?? COMMAND_TIMEOUT_MS,
    };
  }

  async take(ip: string): Promise<void> {
    let result: unknown;
    try {
      result = await withTimeout(
        this.redis.eval(
          TAKE_SCRIPT,
          1,
          credentialWriteKey(ip),
          String(this.options.windowMs),
          String(this.options.limit),
        ),
        this.options.timeoutMs,
      );
    } catch {
      throw new HttpError(
        503,
        'SERVICE_UNAVAILABLE',
        'Credential changes are temporarily unavailable.',
      );
    }

    const parsed = TakeReplySchema.safeParse(result);
    if (!parsed.success || parsed.data !== 1) {
      throw new HttpError(
        429,
        'RATE_LIMIT_EXCEEDED',
        'Too many credential-write attempts.',
      );
    }
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Redis command timed out'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
