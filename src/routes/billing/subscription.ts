import type { FastifyInstance } from 'fastify';

import type { PaddleHttpClient } from '../../billing/paddle-http.ts';
import {
  createPaddlePortalService,
  type PaddlePortalDestination,
} from '../../billing/paddle-portal.ts';
import type { PaddlePaidTier } from '../../billing/paddle-prices.ts';
import type { PaddleReader } from '../../billing/paddle-reader.ts';
import { createSubscriptionCancellationService } from '../../billing/subscription-cancel.ts';
import {
  type CheckoutVerifyInput,
  createSubscriptionCheckoutService,
  type SubscriptionPaddleProjector,
} from '../../billing/subscription-checkout.ts';
import { createSubscriptionDowngradeService } from '../../billing/subscription-downgrade.ts';
import { createSubscriptionUpgradeService } from '../../billing/subscription-upgrade.ts';
import type { PaddleConfig } from '../../config.ts';
import type { PaddleStore } from '../../db/service/paddle-store.ts';
import type { ServiceStore } from '../../db/service/types.ts';
import { setNoStore } from '../../http/credential-request.ts';
import type { CsrfGuard } from '../../http/csrf-middleware.ts';
import { HttpError } from '../../http/errors.ts';
import {
  requireRequestAuth,
  type SessionGuard,
} from '../../http/session-middleware.ts';
import type { Logger } from '../../logger/types.ts';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PADDLE_TRANSACTION_ID_PATTERN = /^txn_[a-z0-9_]+$/;
const TIMESTAMP_PATTERN =
  /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export interface SubscriptionRouteDeps {
  config: PaddleConfig;
  paddleStore: PaddleStore;
  serviceStore: ServiceStore;
  guard: SessionGuard;
  csrf: CsrfGuard;
  logger: Pick<Logger, 'warn'>;
  paddleHttp?: PaddleHttpClient;
  paddleReader?: PaddleReader;
  paddleProjector?: SubscriptionPaddleProjector;
  now?: () => Date;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseCheckoutTier(body: unknown): PaddlePaidTier {
  if (!isPlainObject(body)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Request body must be a JSON object',
    );
  }
  const tierId = body.tier_id;
  if (tierId === 'paid_starter' || tierId === 'paid_pro') {
    return tierId;
  }
  throw new HttpError(
    400,
    'INVALID_TIER',
    'tier_id must be paid_starter or paid_pro',
  );
}

function parseVerifyBody(body: unknown): CheckoutVerifyInput {
  if (body === undefined) return {};
  if (!isPlainObject(body)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Request body must be a JSON object',
    );
  }
  const result: CheckoutVerifyInput = {};
  if (body.intent_id !== undefined) {
    if (
      typeof body.intent_id !== 'string' ||
      !UUID_PATTERN.test(body.intent_id)
    ) {
      throw new HttpError(
        400,
        'INVALID_INTENT_ID',
        'intent_id must be a valid UUID',
      );
    }
    result.intentId = body.intent_id;
  }
  if (body.transaction_id !== undefined) {
    if (
      typeof body.transaction_id !== 'string' ||
      !PADDLE_TRANSACTION_ID_PATTERN.test(body.transaction_id)
    ) {
      throw new HttpError(
        400,
        'INVALID_TRANSACTION_ID',
        'transaction_id must be a valid Paddle transaction ID',
      );
    }
    result.transactionId = body.transaction_id;
  }
  return result;
}

function parsePortalDestination(body: unknown): PaddlePortalDestination {
  if (
    isPlainObject(body) &&
    (body.destination === 'overview' || body.destination === 'payment')
  ) {
    return body.destination;
  }
  throw new HttpError(
    400,
    'INVALID_PORTAL_DESTINATION',
    'destination must be overview or payment',
  );
}

function parseUpgradeId(body: unknown): string {
  if (
    !isPlainObject(body) ||
    typeof body.id !== 'string' ||
    !UUID_PATTERN.test(body.id)
  ) {
    throw new HttpError(400, 'INVALID_UPGRADE_ID', 'id must be a valid UUID');
  }
  return body.id.toLowerCase();
}

function parseDowngradeEffectiveAt(body: unknown): Date {
  const value = isPlainObject(body) ? body.effective_at : undefined;
  if (typeof value === 'string') {
    const datePart = TIMESTAMP_PATTERN.exec(value)?.[1];
    if (datePart) {
      const date = new Date(value);
      const midnight = new Date(`${datePart}T00:00:00.000Z`);
      if (
        Number.isFinite(+date) &&
        Number.isFinite(+midnight) &&
        midnight.toISOString().startsWith(datePart)
      ) {
        return date;
      }
    }
  }
  throw new HttpError(
    400,
    'INVALID_EFFECTIVE_AT',
    'effective_at must be a valid ISO timestamp',
  );
}

export function registerSubscriptionRoutes(
  app: FastifyInstance,
  deps: SubscriptionRouteDeps,
): void {
  const service = createSubscriptionCheckoutService({
    config: deps.config,
    paddleStore: deps.paddleStore,
    serviceStore: deps.serviceStore,
    logger: deps.logger,
    paddleHttp: deps.paddleHttp,
    paddleReader: deps.paddleReader,
    paddleProjector: deps.paddleProjector,
    now: deps.now,
  });

  app.get(
    '/v1/billing/subscription',
    {
      onRequest: async (_request, reply) => setNoStore(reply),
      preHandler: [deps.guard.required],
    },
    async (request) => {
      const { user } = requireRequestAuth(request);
      return service.getSubscription(user.id);
    },
  );

  app.post(
    '/v1/billing/subscription/checkout',
    {
      onRequest: async (_request, reply) => setNoStore(reply),
      preHandler: [
        deps.guard.required,
        async (request) => deps.csrf.sessionMutation(request),
      ],
    },
    async (request) => {
      const { user } = requireRequestAuth(request);
      const tierId = parseCheckoutTier(request.body);
      return service.startCheckout(user, tierId);
    },
  );

  app.post(
    '/v1/billing/subscription/checkout/verify',
    {
      onRequest: async (_request, reply) => setNoStore(reply),
      preHandler: [
        deps.guard.required,
        async (request) => deps.csrf.sessionMutation(request),
      ],
    },
    async (request) => {
      const { user } = requireRequestAuth(request);
      const input = parseVerifyBody(request.body);
      return service.verifyCheckout(user.id, input);
    },
  );

  const upgrade = createSubscriptionUpgradeService(deps);
  app.post(
    '/v1/billing/subscription/upgrade/preview',
    {
      onRequest: async (_request, reply) => setNoStore(reply),
      preHandler: [
        deps.guard.required,
        async (request) => deps.csrf.sessionMutation(request),
      ],
    },
    async (request) => upgrade.preview(requireRequestAuth(request).user.id),
  );

  app.post(
    '/v1/billing/subscription/upgrade/confirm',
    {
      onRequest: async (_request, reply) => setNoStore(reply),
      preHandler: [
        deps.guard.required,
        async (request) => deps.csrf.sessionMutation(request),
      ],
    },
    async (request) =>
      upgrade.confirm(
        requireRequestAuth(request).user.id,
        parseUpgradeId(request.body),
      ),
  );

  const downgrade = createSubscriptionDowngradeService(deps);
  app.post(
    '/v1/billing/subscription/downgrade',
    {
      onRequest: async (_request, reply) => setNoStore(reply),
      preHandler: [
        deps.guard.required,
        async (request) => deps.csrf.sessionMutation(request),
      ],
    },
    async (request) =>
      downgrade.schedule(
        requireRequestAuth(request).user.id,
        parseDowngradeEffectiveAt(request.body),
      ),
  );

  const cancellation = createSubscriptionCancellationService(deps);
  for (const action of ['cancel', 'resume'] as const) {
    app.post(
      `/v1/billing/subscription/${action}`,
      {
        onRequest: async (_request, reply) => setNoStore(reply),
        preHandler: [
          deps.guard.required,
          async (request) => deps.csrf.sessionMutation(request),
        ],
      },
      async (request) =>
        cancellation[action](requireRequestAuth(request).user.id),
    );
  }

  const openPortal = createPaddlePortalService(deps);
  app.post(
    '/v1/billing/subscription/portal',
    {
      onRequest: async (_request, reply) => setNoStore(reply),
      preHandler: [
        deps.guard.required,
        async (request) => deps.csrf.sessionMutation(request),
      ],
    },
    async (request) =>
      openPortal(
        requireRequestAuth(request).user.id,
        parsePortalDestination(request.body),
      ),
  );
}
