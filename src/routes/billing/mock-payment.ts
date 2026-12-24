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
  const requireTestKey = async (request: FastifyRequest): Promise<void> => {
    if (request.apiKeyUser?.keyType !== 'test') {
      throw new HttpError(
        403,
        'TEST_KEY_REQUIRED',
        'Mock payments require a test API key',
      );
    }
  };

  app.post<{ Body: MockPaymentBody }>(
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

      const result = await service.pay({
        userId: request.apiKeyUser!.id,
        packId: body.pack_id,
        referenceId: body.reference_id,
      });
      return reply.send(result);
    },
  );
}
