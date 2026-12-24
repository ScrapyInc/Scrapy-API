import type { FastifyInstance } from 'fastify';

import { setNoStore } from '../../http/credential-request.ts';
import { HttpError } from '../../http/errors.ts';
import { requireRequestAuth } from '../../http/session-middleware.ts';
import { type KeyRouteDeps, toPublicKey } from './key-view.ts';

export function registerListKeys(
  app: FastifyInstance,
  deps: KeyRouteDeps,
): void {
  app.get(
    '/v1/auth/keys',
    { preHandler: [deps.guard.required] },
    async (request, reply) => {
      setNoStore(reply);
      const auth = requireRequestAuth(request);
      const page = parseKeyPage(request.query);
      const keys = await deps.store.withSnapshot(async (reader) =>
        reader.findApiKeysByUserId(auth.user.id),
      );

      return {
        keys: keys
          .slice(page.offset, page.offset + page.limit)
          .map(toPublicKey),
        total: keys.length,
        limit: page.limit,
        offset: page.offset,
      };
    },
  );
}

function parseKeyPage(query: unknown): { limit: number; offset: number } {
  const record =
    query !== null && typeof query === 'object'
      ? (query as Record<string, unknown>)
      : {};
  return {
    limit: parsePageNumber(record.limit, 50, 'limit'),
    offset: parsePageNumber(record.offset, 0, 'offset'),
  };
}

function parsePageNumber(
  value: unknown,
  fallback: number,
  path: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid page', [{ path }]);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid page', [{ path }]);
  }
  return parsed;
}
