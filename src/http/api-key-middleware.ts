import type { FastifyReply, FastifyRequest } from 'fastify';
import { parseApiKey, validateApiKey } from '../auth/api-keys.ts';
import type { SqlPool } from '../db/rows.ts';
import { createServiceStore } from '../db/service/index.ts';
import type { ServiceStore } from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';

interface ApiKeyUser {
  id: string;
  email: string;
  tier: string;
  apiKeyId: string;
  keyType: 'live' | 'test';
}

declare module 'fastify' {
  interface FastifyRequest {
    apiKeyUser?: ApiKeyUser;
  }
}

export type ApiKeyMiddleware = ReturnType<typeof createApiKeyMiddleware>;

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

    const apiKey = await store.withSnapshot(async (reader) =>
      reader.findApiKeyByKeyId(keyId),
    );
    if (!apiKey) {
      throw new HttpError(401, 'INVALID_API_KEY', 'Invalid API key');
    }

    if (!apiKey.isActive) {
      throw new HttpError(401, 'API_KEY_REVOKED', 'API key has been revoked');
    }

    if (apiKey.revokedAt) {
      throw new HttpError(401, 'API_KEY_REVOKED', 'API key has been revoked');
    }

    if (apiKey.expiresAt && apiKey.expiresAt < new Date()) {
      throw new HttpError(401, 'API_KEY_EXPIRED', 'API key has expired');
    }

    const valid = validateApiKey(secret, apiKey.keyHash);
    if (!valid) {
      throw new HttpError(401, 'INVALID_API_KEY', 'Invalid API key');
    }

    const user = await store.withSnapshot(async (reader) =>
      reader.findUserById(apiKey.userId),
    );
    if (!user) {
      throw new HttpError(401, 'INVALID_API_KEY', 'Invalid API key');
    }

    const currentNow = now();
    const shouldUpdate =
      apiKey.lastUsedAt === null ||
      currentNow.getTime() - apiKey.lastUsedAt.getTime() >= lastUsedSpacerMs;

    if (shouldUpdate) {
      try {
        await touchApiKeyLastUsed(apiKey.id, currentNow, lastUsedSpacerMs);
      } catch (err) {
        request.log.error(
          { err, apiKeyId: apiKey.id },
          'api_key_last_used_update_failed',
        );
      }
    }

    request.apiKeyUser = {
      id: user.id,
      email: user.email,
      tier: user.tierId,
      apiKeyId: apiKey.id,
      keyType: apiKey.keyType,
    };
  };
}
