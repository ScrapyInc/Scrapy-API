import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { MockPaymentService } from '../../billing/mock-payment.ts';
import { HttpError } from '../../http/errors.ts';

export const MOCK_PAYMENT_PATH = '/v1/billing/credits/mock-payment';

type PreHandler = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<void>;

interface MockPaymentBody {
  pack_id?: unknown;
  reference_id?: unknown;
}

export function registerMockPayment(
  app: FastifyInstance,
  service: MockPaymentService,
  requireApiKey: PreHandler,
): void {
  const requireTestKey = (request: FastifyRequest): Promise<void> => {
    if (request.apiKeyUser?.keyType !== 'test') {
      return Promise.reject(
        new HttpError(
          403,
          'TEST_KEY_REQUIRED',
          'Mock payments require a test API key',
        ),
      );
    }
    return Promise.resolve();
  };

  app.post<{ Body: MockPaymentBody | undefined }>(
    MOCK_PAYMENT_PATH,
    { preHandler: [requireApiKey, requireTestKey] },
    async (request, reply) => {
      const body = request.body ?? {};
      if (typeof body.pack_id !== 'string' || body.pack_id.length === 0) {
        throw new HttpError(400, 'INVALID_PACK', 'pack_id is required');
      }
      if (
        typeof body.reference_id !== 'string' ||
        body.reference_id.length === 0
      ) {
        throw new HttpError(
          400,
          'INVALID_REFERENCE_ID',
          'reference_id is required',
        );
      }

      const apiKeyUser = request.apiKeyUser;
      if (!apiKeyUser) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const result = await service.pay({
        userId: apiKeyUser.id,
        packId: body.pack_id,
        referenceId: body.reference_id,
      });
      return reply.send(result);
    },
  );
}
