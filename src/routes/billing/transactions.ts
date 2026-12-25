import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { parseBillingWindow } from '../../billing/period.ts';
import type { ServiceStore } from '../../db/service/types.ts';
import { setNoStore } from '../../http/credential-request.ts';
import { HttpError } from '../../http/errors.ts';
import {
  requireRequestAuth,
  type SessionGuard,
} from '../../http/session-middleware.ts';

interface TransactionsRouteDeps {
  store: ServiceStore;
  guard: SessionGuard;
  now?: () => Date;
}

const TransactionsQuerySchema = z.looseObject({
  period: z.unknown().optional(),
  as_of: z.unknown().optional(),
  limit: z.unknown().optional(),
  offset: z.unknown().optional(),
});

export function registerTransactions(
  app: FastifyInstance,
  deps: TransactionsRouteDeps,
): void {
  app.get(
    '/v1/billing/transactions',
    {
      onRequest: (_request, reply, done) => {
        setNoStore(reply);
        done();
      },
      preHandler: [deps.guard.required],
    },
    async (request) => {
      const { user } = requireRequestAuth(request);
      const parsedQuery = TransactionsQuerySchema.safeParse(request.query);
      const query = parsedQuery.success ? parsedQuery.data : {};
      const limit = readQueryInt(query.limit, 20, 1, 100);
      if (limit === null) {
        throw new HttpError(
          400,
          'INVALID_LIMIT',
          'limit must be an integer from 1 to 100',
        );
      }
      const offset = readQueryInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
      if (offset === null) {
        throw new HttpError(
          400,
          'INVALID_OFFSET',
          'offset must be an integer greater than or equal to 0',
        );
      }

      const now = deps.now ? deps.now() : new Date();
      const window = parseBillingWindow(
        { period: query.period, as_of: query.as_of },
        now,
      );

      const page = await deps.store.withSnapshot((reader) =>
        reader.readBillingTransactionPage(
          user.id,
          window.start,
          window.end,
          limit,
          offset,
        ),
      );

      return {
        period: window.period,
        as_of: window.asOf.toISOString(),
        transactions: page.transactions.map((tx) => ({
          id: tx.id,
          amount: tx.amount,
          amount_cents: tx.amountCents,
          reason: tx.reason,
          reference_id: tx.referenceId,
          created_at: tx.createdAt.toISOString(),
        })),
        limit,
        offset,
        total: page.total,
        has_more: offset + page.transactions.length < page.total,
      };
    },
  );
}

function readQueryInt(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum)
    return null;
  return parsed;
}
