import type { FastifyInstance } from 'fastify';

import { listCreditPacks, type CreditPack } from '../../billing/credit-packs.ts';

function toPackResponse(pack: CreditPack) {
  return {
    id: pack.id,
    amount_usd: pack.amountUsd,
    credits: pack.credits,
  };
}

/** Registers the public credit-packs catalog endpoint. */
export function registerPacks(app: FastifyInstance, mockTopUpEnabled: boolean): void {
  app.get('/v1/billing/packs', async (_request, reply) => {
    return reply.send({
      packs: listCreditPacks().map(toPackResponse),
      mock_topup_enabled: mockTopUpEnabled,
    });
  });
}
