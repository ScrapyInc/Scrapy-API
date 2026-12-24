import type { FastifyInstance } from 'fastify';

import {
  type CreditPack,
  listCreditPacks,
} from '../../billing/credit-packs.ts';

function toPackResponse(pack: CreditPack) {
  return {
    id: pack.id,
    amount_usd: pack.amountUsd,
    credits: pack.credits,
  };
}

export function registerPacks(
  app: FastifyInstance,
  mockTopUpEnabled: boolean,
): void {
  app.get('/v1/billing/packs', async (_request, reply) => {
    return reply.send({
      packs: listCreditPacks().map(toPackResponse),
      mock_topup_enabled: mockTopUpEnabled,
    });
  });
}
