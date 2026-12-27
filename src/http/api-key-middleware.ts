import type { FastifyReply, FastifyRequest } from 'fastify';
import { parseApiKey, validateApiKey } from '../auth/api-keys.ts';
import type { SqlPool } from '../db/rows.ts';
import { createServiceStore } from '../db/service/index.ts';
import type { ServiceStore, Tier } from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';

export interface PreloadedMeteringData {
  tier: Tier | null;
  creditBalance: number;
}

interface ApiKeyUser {
  id: string;
  email: string;
  tier: string;
  apiKeyId: string;
  keyType: 'live' | 'test';
  meteringData?: PreloadedMeteringData;
}

declare module 'fastify' {
  interface FastifyRequest {
    apiKeyUser?: ApiKeyUser;
  }
}

export type ApiKeyMiddleware = ReturnType<typeof createApiKeyMiddleware>;

const MAX_TRACKED_TOUCH_KEYS = 10_000;

export function createApiKeyMiddleware(
  servicePool: SqlPool,
  logger: Logger,
  options?: {
    lastUsedSpacerMs?: number;
    store?: ServiceStore;
    now?: () => Date;
    touchApiKeyLastUsed?: (
      id: string,
      now: Date,
      spacerMs: number,
    ) => Promise<void>;
  },
) {
  const lastUsedSpacerMs = options?.lastUsedSpacerMs ?? 60_000;
  const store = options?.store ?? createServiceStore(servicePool, logger);
  const now = options?.now ?? (() => new Date());
  const touchApiKeyLastUsed =
    options?.touchApiKeyLastUsed ??
    ((id, n, spacer) => store.touchApiKeyLastUsed(id, n, spacer));
  const lastTouchStartedAt = new Map<string, number>();

  function scheduleTouch(
    request: FastifyRequest,
    apiKeyId: string,
    lastUsedAt: Date | null,
    currentNow: Date,
  ): void {
    const currentMs = currentNow.getTime();
    const dbStale =
      lastUsedAt === null ||
      currentMs - lastUsedAt.getTime() >= lastUsedSpacerMs;
    if (!dbStale) return;

    const lastDispatched = lastTouchStartedAt.get(apiKeyId);
    const localStale =
      lastUsedSpacerMs === 0 ||
      lastDispatched === undefined ||
      currentMs - lastDispatched >= lastUsedSpacerMs;
    if (!localStale) return;

    if (lastUsedSpacerMs > 0) {
      if (lastTouchStartedAt.size >= MAX_TRACKED_TOUCH_KEYS) {
        lastTouchStartedAt.clear();
      }
      lastTouchStartedAt.set(apiKeyId, currentMs);
    }

    void touchApiKeyLastUsed(apiKeyId, currentNow, lastUsedSpacerMs).catch(
      (err: unknown) => {
        if (lastTouchStartedAt.get(apiKeyId) === currentMs) {
          lastTouchStartedAt.delete(apiKeyId);
        }
        request.log.error({ err, apiKeyId }, 'api_key_last_used_update_failed');
      },
    );
  }

  return async (
    request: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> => {
    void _reply;
    const authHeader = request.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      throw new HttpError(
        401,
        'UNAUTHORIZED',
        'Missing or invalid authorization header',
      );
    }

    const token = authHeader.slice(7);
    const parsed = parseApiKey(token);
    if (!parsed) {
      throw new HttpError(401, 'INVALID_API_KEY', 'Invalid API key format');
    }

    const { keyId, secret } = parsed;
    const resolved = await store.resolveApiKeyContext(keyId);
    if (!resolved) {
      throw new HttpError(401, 'INVALID_API_KEY', 'Invalid API key');
    }

    const { apiKey, user, tier, creditBalance } = resolved;

    if (!apiKey.isActive) {
      throw new HttpError(401, 'API_KEY_REVOKED', 'API key has been revoked');
    }

    if (apiKey.revokedAt) {
      throw new HttpError(401, 'API_KEY_REVOKED', 'API key has been revoked');
    }

    const currentNow = now();
    if (apiKey.expiresAt && apiKey.expiresAt < currentNow) {
      throw new HttpError(401, 'API_KEY_EXPIRED', 'API key has expired');
    }

    const valid = validateApiKey(secret, apiKey.keyHash);
    if (!valid) {
      throw new HttpError(401, 'INVALID_API_KEY', 'Invalid API key');
    }

    if (!user) {
      throw new HttpError(401, 'INVALID_API_KEY', 'Invalid API key');
    }

    scheduleTouch(request, apiKey.id, apiKey.lastUsedAt, currentNow);

    request.apiKeyUser = {
      id: user.id,
      email: user.email,
      tier: user.tierId,
      apiKeyId: apiKey.id,
      keyType: apiKey.keyType,
      meteringData: {
        tier,
        creditBalance,
      },
    };
  };
}
