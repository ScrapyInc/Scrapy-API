import type { FastifyRequest, FastifyReply } from 'fastify';

import { createServiceStore } from '../db/service/index.ts';
import { decrementCounters } from '../metering/index.ts';
import type { MeteringDeps, MeteringRequestContext } from './metering-middleware.ts';

export function createMeteringPostHandler(deps: MeteringDeps) {
  return function completeMetering(
    request: FastifyRequest,
    reply: FastifyReply,
    payload: unknown
  ): Promise<unknown> {
    return finalizeMetering(deps, request, reply, payload);
  };
}

/**
 * onSend hook that settles a metered call before headers are sent. Quota-covered
 * calls keep their tier-cap reservation and never touch credits. Over-quota
 * calls are charged to credits on success; failed responses restore the
 * pre-charge credit header and release a quota reservation if one is held.
 */
export async function finalizeMetering(
  deps: MeteringDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown
): Promise<unknown> {
  const metering = request.metering;
  if (!metering) return payload;

  if (reply.statusCode >= 400) {
    await releaseReservation(deps, request, reply, metering);
    return payload;
  }

  // Quota-covered calls and zero-cost tiers do not touch the credit ledger.
  if (metering.quotaCovered || metering.cost === 0) return payload;

  const store = createServiceStore(deps.servicePool, deps.logger);
  try {
    const result = await store.deductCreditsWithLedger(
      metering.userId,
      metering.cost,
      metering.referenceId,
      metering.apiKeyId
    );
    reply.header('x-credits-remaining', String(result.newBalance));
    deps.logger.info('metering settled', {
      requestId: request.id,
      apiKeyId: metering.apiKeyId,
      cost: metering.cost,
      duplicate: result.duplicate,
    });
  } catch (error) {
    deps.logger.error('Failed to settle metering', {
      requestId: request.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return payload;
}

/** Gives back the cap unit reserved for a quota-covered request that errored. */
async function releaseReservation(
  deps: MeteringDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  metering: MeteringRequestContext,
): Promise<void> {
  try {
    if (metering.quotaCovered) {
      await decrementCounters(deps.redis, metering.userId, metering.tier, metering.counterDate);
      if (metering.tierCapRemaining >= 0) {
        reply.header('x-tier-cap-remaining', String(metering.tierCapRemaining + 1));
      }
    }
    // Not charged: show the balance the caller still has.
    reply.header('x-credits-remaining', String(metering.creditsRemaining + metering.cost));
    deps.logger.info('metering released', {
      requestId: request.id,
      apiKeyId: metering.apiKeyId,
      status: reply.statusCode,
    });
  } catch (error) {
    deps.logger.error('Failed to release metering reservation', {
      requestId: request.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
