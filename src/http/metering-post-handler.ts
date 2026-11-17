import type { FastifyRequest, FastifyReply } from 'fastify';

import { createServiceStore } from '../db/service/index.ts';
import type { MeteringDeps } from './metering-middleware.ts';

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
 * onSend hook that settles a successful metered call before headers are sent,
 * so x-credits-remaining reflects the committed balance.
 */
export async function finalizeMetering(
  deps: MeteringDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown
): Promise<unknown> {
  const metering = request.metering;
  if (!metering || reply.statusCode >= 400) return payload;

  const store = createServiceStore(deps.servicePool, deps.logger);
  try {
    const result = await store.deductCreditsWithLedger(
      metering.userId,
      metering.cost,
      metering.referenceId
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
