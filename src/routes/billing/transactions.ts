import type { FastifyInstance } from 'fastify';

import type { ServiceStore } from '../../db/service/types.ts';
import { setNoStore } from '../../http/credential-request.ts';
import { requireRequestAuth, type SessionGuard } from '../../http/session-middleware.ts';

interface TransactionResponse {
  id: string;
  amount: number;
  reason: string;
  reference_id: string | null;
  created_at: string;
}

interface TransactionsResponse {
  transactions: TransactionResponse[];
  limit: number;
  offset: number;
  has_more: boolean;
}

export function registerTransactions(
  app: FastifyInstance,
  deps: { store: ServiceStore; guard: SessionGuard }
): void {
  app.get(
    '/v1/billing/transactions',
    {
      onRequest: async (_request, reply) => setNoStore(reply),
      preHandler: [deps.guard.required],
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
            offset: { type: 'integer', minimum: 0, default: 0 },
          },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['transactions', 'limit', 'offset', 'has_more'],
            properties: {
              transactions: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['id', 'amount', 'reason', 'reference_id', 'created_at'],
                  properties: {
                    id: { type: 'string' },
                    amount: { type: 'integer' },
                    reason: { type: 'string' },
                    reference_id: { type: ['string', 'null'] },
                    created_at: { type: 'string', format: 'date-time' },
                  },
                },
              },
              limit: { type: 'integer', minimum: 1, maximum: 100 },
              offset: { type: 'integer', minimum: 0 },
              has_more: { type: 'boolean' },
            },
          },
          400: {
            type: 'object',
            additionalProperties: false,
            required: ['error'],
            properties: {
              error: {
                type: 'object',
                additionalProperties: false,
                required: ['code', 'message'],
                properties: {
                  code: { type: 'string' },
                  message: { type: 'string' },
                },
              },
            },
          },
          401: {
            type: 'object',
            additionalProperties: false,
            required: ['error'],
            properties: {
              error: {
                type: 'object',
                additionalProperties: false,
                required: ['code', 'message'],
                properties: {
                  code: { type: 'string' },
                  message: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
    async (request) => {
      const { user } = requireRequestAuth(request);

      const query = request.query as { limit?: string; offset?: string };
      const limitParam = query.limit;
      const offsetParam = query.offset;

      const limit = limitParam !== undefined ? Number.parseInt(limitParam, 10) : 20;
      const offset = offsetParam !== undefined ? Number.parseInt(offsetParam, 10) : 0;

      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error('INVALID_LIMIT');
      }
      if (!Number.isInteger(offset) || offset < 0) {
        throw new Error('INVALID_OFFSET');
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
