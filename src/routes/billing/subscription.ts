import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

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
const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}T$/;
const ISO_TIME_HMS = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;
const ISO_OFFSET_HM = /^[+-](?:[01]\d|2[0-3]):[0-5]\d$/;
const DIGITS_ONLY = /^\d+$/;
const PlainObjectSchema = z.looseObject({});

function extractTimestampDatePart(value: string): string | null {
  if (value.length < 20 || !ISO_DATE_PREFIX.test(value.slice(0, 11))) {
    return null;
  }
  if (!ISO_TIME_HMS.test(value.slice(11, 19))) return null;
  let offsetStart = 19;
  if (value[offsetStart] === '.') {
    const relativeEnd = value.slice(offsetStart + 1).search(/[Z+-]/);
    const endIdx = relativeEnd === -1 ? -1 : offsetStart + 1 + relativeEnd;
    const frac =
      endIdx > offsetStart ? value.slice(offsetStart + 1, endIdx) : '';
    if (!DIGITS_ONLY.test(frac)) return null;
    offsetStart = endIdx;
  }
  const zone = value.slice(offsetStart);
  if (zone !== 'Z' && !ISO_OFFSET_HM.test(zone)) return null;
  return value.slice(0, 10);
}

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

function parsePlainObject(body: unknown): { [key: string]: unknown } | null {
  const parsed = PlainObjectSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

function parseCheckoutTier(body: unknown): PaddlePaidTier {
  const object = parsePlainObject(body);
  if (object === null) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Request body must be a JSON object',
    );
  }
  const tierId = object.tier_id;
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
  const object = parsePlainObject(body);
  if (object === null) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Request body must be a JSON object',
    );
  }
  const result: CheckoutVerifyInput = {};
  if (object.intent_id !== undefined) {
    if (
      typeof object.intent_id !== 'string' ||
      !UUID_PATTERN.test(object.intent_id)
    ) {
      throw new HttpError(
        400,
        'INVALID_INTENT_ID',
        'intent_id must be a valid UUID',
      );
    }
    result.intentId = object.intent_id;
  }
  if (object.transaction_id !== undefined) {
    if (
      typeof object.transaction_id !== 'string' ||
      !PADDLE_TRANSACTION_ID_PATTERN.test(object.transaction_id)
    ) {
      throw new HttpError(
        400,
        'INVALID_TRANSACTION_ID',
        'transaction_id must be a valid Paddle transaction ID',
      );
    }
    result.transactionId = object.transaction_id;
  }
  return result;
}

function parsePortalDestination(body: unknown): PaddlePortalDestination {
  const object = parsePlainObject(body);
  if (
    object !== null &&
    (object.destination === 'overview' || object.destination === 'payment')
  ) {
    return object.destination;
  }
  throw new HttpError(
    400,
    'INVALID_PORTAL_DESTINATION',
    'destination must be overview or payment',
  );
}

function parseUpgradeId(body: unknown): string {
  const object = parsePlainObject(body);
  if (
    object === null ||
    typeof object.id !== 'string' ||
    !UUID_PATTERN.test(object.id)
  ) {
    throw new HttpError(400, 'INVALID_UPGRADE_ID', 'id must be a valid UUID');
  }
  return object.id.toLowerCase();
}

function parseDowngradeEffectiveAt(body: unknown): Date {
  const object = parsePlainObject(body);
  const value = object?.effective_at;
  if (typeof value === 'string') {
    const datePart = extractTimestampDatePart(value);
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
      onRequest: (_request, reply, done) => {
        setNoStore(reply);
        done();
      },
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
      onRequest: (_request, reply, done) => {
        setNoStore(reply);
        done();
      },
      preHandler: [
        deps.guard.required,
        (request) =>
          Promise.resolve().then(() => {
            deps.csrf.sessionMutation(request);
          }),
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
      onRequest: (_request, reply, done) => {
        setNoStore(reply);
        done();
      },
      preHandler: [
        deps.guard.required,
        (request) =>
          Promise.resolve().then(() => {
            deps.csrf.sessionMutation(request);
          }),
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
      onRequest: (_request, reply, done) => {
        setNoStore(reply);
        done();
      },
      preHandler: [
        deps.guard.required,
        (request) =>
          Promise.resolve().then(() => {
            deps.csrf.sessionMutation(request);
          }),
      ],
    },
    async (request) => upgrade.preview(requireRequestAuth(request).user.id),
  );

  app.post(
    '/v1/billing/subscription/upgrade/confirm',
    {
      onRequest: (_request, reply, done) => {
        setNoStore(reply);
        done();
      },
      preHandler: [
        deps.guard.required,
        (request) =>
          Promise.resolve().then(() => {
            deps.csrf.sessionMutation(request);
          }),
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
      onRequest: (_request, reply, done) => {
        setNoStore(reply);
        done();
      },
      preHandler: [
        deps.guard.required,
        (request) =>
          Promise.resolve().then(() => {
            deps.csrf.sessionMutation(request);
          }),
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
        onRequest: (_request, reply, done) => {
          setNoStore(reply);
          done();
        },
        preHandler: [
          deps.guard.required,
          (request) =>
            Promise.resolve().then(() => {
              deps.csrf.sessionMutation(request);
            }),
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
      onRequest: (_request, reply, done) => {
        setNoStore(reply);
        done();
      },
      preHandler: [
        deps.guard.required,
        (request) =>
          Promise.resolve().then(() => {
            deps.csrf.sessionMutation(request);
          }),
      ],
    },
    async (request) =>
      openPortal(
        requireRequestAuth(request).user.id,
        parsePortalDestination(request.body),
      ),
  );
}
