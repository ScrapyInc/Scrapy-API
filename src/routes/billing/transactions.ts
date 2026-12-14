import type { FastifyInstance } from 'fastify';

import type { ServiceStore } from '../../db/service/types.ts';
import { setNoStore } from '../../http/credential-request.ts';
import { HttpError } from '../../http/errors.ts';
import { requireRequestAuth, type SessionGuard } from '../../http/session-middleware.ts';

export function registerTransactions(
  app: FastifyInstance,
  deps: { store: ServiceStore; guard: SessionGuard }
): void {
  app.get(
    '/v1/billing/transactions',
    {
      onRequest: async (_request, reply) => setNoStore(reply),
      preHandler: [deps.guard.required],
    },
    async (request) => {
      const { user } = requireRequestAuth(request);
      const query = request.query as { limit?: unknown; offset?: unknown };
      const limit = readQueryInt(query.limit, 20, 1, 100);
      const offset = readQueryInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);

      if (limit === null) {
        throw new HttpError(400, 'INVALID_LIMIT', 'limit must be an integer from 1 to 100');
      }
      if (offset === null) {
        throw new HttpError(400, 'INVALID_OFFSET', 'offset must be an integer greater than or equal to 0');
      }

      const rows = await deps.store.withSnapshot((reader) =>
        reader.findCreditTransactionsByUser(user.id, limit + 1, offset)
      );
      const hasMore = rows.length > limit;
      const transactions = hasMore ? rows.slice(0, limit) : rows;

      return {
        transactions: transactions.map((tx) => ({
          id: tx.id,
          amount: tx.amount,
          reason: tx.reason,
          reference_id: tx.referenceId,
          created_at: tx.createdAt.toISOString(),
        })),
        limit,
        offset,
        has_more: hasMore,
      };
    }
  );
}

function readQueryInt(value: unknown, fallback: number, minimum: number, maximum: number): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) return null;
  return parsed;
}
