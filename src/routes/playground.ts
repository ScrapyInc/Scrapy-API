import type { FastifyInstance, FastifyReply } from 'fastify';

import type { AuthConfig } from '../config.ts';
import type { CatalogStore } from '../db/catalog.ts';
import { HttpError, mapError } from '../http/errors.ts';
import { isAllowedOrigin } from '../http/request-origin.ts';
import type { Logger } from '../logger/types.ts';
import type {
  PlaygroundLimiter,
  PlaygroundReservation,
} from '../playground/limiter.ts';
import type { TurnstileVerifier } from '../playground/turnstile.ts';
import {
  createSearchRunner,
  parseSearchRequest,
  type SearchConfig,
} from '../search/execute.ts';

interface PlaygroundDeps {
  catalog: CatalogStore;
  searchConfig: SearchConfig;
  limiter: PlaygroundLimiter;
  turnstile: TurnstileVerifier;
}

export function registerPlayground(
  app: FastifyInstance,
  authConfig: AuthConfig,
  logger: Logger,
  deps: PlaygroundDeps | undefined,
): void {
  const search =
    deps &&
    createSearchRunner(
      deps.catalog,
      deps.searchConfig,
      logger,
      'playground_search',
    );

  app.get(
    '/v1/playground/search',
    {
      onRequest: async (_request, reply) => {
        reply.header('cache-control', 'no-store');
      },
    },
    async (request, reply) => {
      if (!deps || !search) throw unavailable();

      const fetchSite = request.headers['sec-fetch-site'];
      if (
        fetchSite !== undefined &&
        fetchSite !== 'same-origin' &&
        fetchSite !== 'none'
      ) {
        throw new HttpError(
          403,
          'FORBIDDEN',
          'Cross-site requests are not allowed',
        );
      }
      const { origin } = request.headers;
      if (origin !== undefined && !isAllowedOrigin(origin, authConfig)) {
        throw new HttpError(403, 'FORBIDDEN', 'Origin not allowed');
      }

      const token = request.headers['x-turnstile-token'];
      if (
        typeof token !== 'string' ||
        token.length > 2048 ||
        token.trim() === ''
      ) {
        throw new HttpError(
          403,
          'TURNSTILE_REQUIRED',
          'A Turnstile token is required',
        );
      }

      const input = parseSearchRequest(
        request.query,
        deps.searchConfig.markets,
      );
      const admission = await deps.limiter.reserve(request.ip, token);
      if (admission.kind === 'unavailable') throw unavailable();
      reply
        .header('x-playground-limit', String(admission.dailyLimit))
        .header('x-playground-remaining', String(admission.dailyRemaining))
        .header('x-playground-reset-at', admission.resetAt);
      if (admission.kind === 'limited') {
        throw new HttpError(
          429,
          'PLAYGROUND_RATE_LIMITED',
          'Playground rate limit exceeded',
          undefined,
          admission.retryAfterSeconds,
        );
      }
      if (admission.kind === 'replay') throw turnstileFailed();

      const verification = await deps.turnstile
        .verify({
          token,
          remoteIp: request.ip,
          idempotencyKey: request.id,
        })
        .catch(() => ({ status: 'unavailable' as const }));
      if (verification.status !== 'verified') {
        await refundDailySlot(deps.limiter, admission.reservation, reply);
        if (verification.status === 'unavailable') throw unavailable();
        throw turnstileFailed();
      }

      try {
        return await search(request, input);
      } catch (error) {
        if (mapError(error).statusCode >= 500) {
          await refundDailySlot(deps.limiter, admission.reservation, reply);
        }
        throw error;
      }
    },
  );
}

async function refundDailySlot(
  limiter: PlaygroundLimiter,
  reservation: PlaygroundReservation,
  reply: FastifyReply,
): Promise<void> {
  const result = await limiter.refund(reservation);
  if (result.kind === 'ok')
    reply.header('x-playground-remaining', String(result.dailyRemaining));
}

function unavailable(): HttpError {
  return new HttpError(
    503,
    'PLAYGROUND_UNAVAILABLE',
    'Playground unavailable',
    undefined,
    5,
  );
}

function turnstileFailed(): HttpError {
  return new HttpError(
    403,
    'TURNSTILE_FAILED',
    'Turnstile verification failed',
  );
}
