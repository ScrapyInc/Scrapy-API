import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { ConfigError, loadConfig } from '../config.ts';
import { createServicePool } from '../db/pool.ts';
import { type PaddleStore, PgPaddleStore } from '../db/service/paddle-store.ts';
import type {
  PaddleCheckoutIntent,
  PaddleEnvironment,
  PaddleEventInboxRow,
  UserSubscription,
} from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';
import { createLoggerFactory } from '../logger/factory.ts';
import { createConsoleTransport } from '../logger/transports/console.ts';
import type { Logger } from '../logger/types.ts';
import { PaddleHttpError } from './paddle-http.ts';
import { requirePaddleEnvironment } from './paddle-prices.ts';
import {
  createPaddleProjector,
  PaddleProjectionConflictError,
} from './paddle-projection.ts';

const POLL_INTERVAL_MS = 2_000;
const INBOX_LIMIT = 10;
const INBOX_LEASE_MS = 120_000;
const RECONCILIATION_LIMIT = 5;
const SUBSCRIPTION_RETRY_MS = 60_000;
const CHECKOUT_PENDING_RETRY_MS = 15_000;
const MAX_RETRY_MS = 15 * 60_000;
const USER_ID =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const PROVIDER_ID = /^[a-z0-9]+_[a-z0-9_]+$/;

export interface BillingWorkerDeps {
  environment: PaddleEnvironment;
  store: Pick<
    PaddleStore,
    | 'leaseDuePaddleEvents'
    | 'markPaddleEventProcessed'
    | 'releasePaddleEventForRetry'
    | 'findSubscriptionBySubscriptionId'
    | 'findSubscriptionByCustomerId'
    | 'listDueSubscriptionReconciliations'
    | 'claimDueSubscriptionReconciliation'
    | 'listDueCheckoutIntentReconciliations'
    | 'claimDueCheckoutIntentReconciliation'
  >;
  projector: ReturnType<typeof createPaddleProjector>;
  logger: Pick<Logger, 'warn'>;
  now?: () => Date;
}

interface ResolvedWorkerDeps extends BillingWorkerDeps {
  now: () => Date;
}

function providerId(value: unknown, prefix: string): string | undefined {
  if (
    typeof value === 'string' &&
    value.startsWith(prefix) &&
    PROVIDER_ID.test(value)
  ) {
    return value;
  }
  return undefined;
}

async function eventUser(
  store: BillingWorkerDeps['store'],
  event: PaddleEventInboxRow,
): Promise<string | undefined> {
  const { environment, eventType, payload } = event;
  const customData = payload.custom_data;
  if (
    customData &&
    typeof customData === 'object' &&
    'user_id' in customData &&
    typeof customData.user_id === 'string' &&
    USER_ID.test(customData.user_id)
  ) {
    return customData.user_id;
  }
  const subscriptionRef = eventType.startsWith('subscription.')
    ? payload.id
    : payload.subscription_id;
  const subscriptionId = providerId(subscriptionRef, 'sub_');
  if (subscriptionId) {
    const subscription = await store.findSubscriptionBySubscriptionId(
      environment,
      subscriptionId,
    );
    if (subscription) return subscription.userId;
  }
  const customerRef = eventType.startsWith('customer.')
    ? payload.id
    : payload.customer_id;
  const customerId = providerId(customerRef, 'ctm_');
  if (customerId) {
    const subscription = await store.findSubscriptionByCustomerId(
      environment,
      customerId,
    );
    return subscription?.userId;
  }
  return undefined;
}

function eventTransaction(event: PaddleEventInboxRow): string | undefined {
  const { eventType, payload } = event;
  if (eventType === 'subscription.created') {
    return providerId(payload.transaction_id, 'txn_');
  }
  if (eventType.startsWith('transaction.')) {
    return providerId(payload.id, 'txn_');
  }
  return undefined;
}

function errorKind(error: unknown): string {
  if (error instanceof PaddleHttpError) {
    return `paddle_http_${error.status}`;
  }
  if (error instanceof PaddleProjectionConflictError) {
    return 'projection_conflict';
  }
  return 'unexpected_error';
}

async function scheduleInboxRetry(
  deps: ResolvedWorkerDeps,
  eventId: string,
  leaseToken: string,
  attempts: number,
  error: unknown,
): Promise<void> {
  const delay = Math.min(MAX_RETRY_MS, 1_000 * 2 ** Math.max(0, attempts - 1));
  deps.logger.warn('Paddle event reconciliation failed', {
    environment: deps.environment,
    attempts,
    failure: errorKind(error),
  });
  try {
    await deps.store.releasePaddleEventForRetry(
      deps.environment,
      eventId,
      leaseToken,
      new Date(deps.now().getTime() + delay),
    );
  } catch {
    deps.logger.warn('Paddle event retry could not be scheduled', {
      environment: deps.environment,
      attempts,
    });
  }
}

async function processInboxEvent(
  deps: ResolvedWorkerDeps,
  event: PaddleEventInboxRow,
  leaseToken: string,
): Promise<void> {
  const { eventId, attempts } = event;
  try {
    const userId = await eventUser(deps.store, event);
    if (userId) {
      const transactionId = eventTransaction(event);
      await deps.projector.reconcileUserSubscription({
        userId,
        environment: deps.environment,
        ...(transactionId ? { transactionId } : {}),
      });
    }
    const marked = await deps.store.markPaddleEventProcessed(
      deps.environment,
      eventId,
      leaseToken,
      deps.now(),
    );
    if (!marked) {
      deps.logger.warn('Paddle event lease was lost', {
        environment: deps.environment,
        attempts,
      });
    }
  } catch (error) {
    await scheduleInboxRetry(deps, eventId, leaseToken, attempts, error);
  }
}

async function drainPaddleInbox(
  deps: ResolvedWorkerDeps,
  signal?: AbortSignal,
): Promise<void> {
  for (let index = 0; index < INBOX_LIMIT && !signal?.aborted; index += 1) {
    const leaseToken = randomUUID();
    const [event] = await deps.store.leaseDuePaddleEvents(
      1,
      leaseToken,
      INBOX_LEASE_MS,
      deps.now(),
      deps.environment,
    );
    if (!event) {
      break;
    }
    await processInboxEvent(deps, event, leaseToken);
  }
}

async function reconcileDueSubscriptions(
  deps: ResolvedWorkerDeps,
  rows: readonly UserSubscription[],
  dueAt: Date,
  signal?: AbortSignal,
): Promise<void> {
  for (const row of rows) {
    if (signal?.aborted) {
      return;
    }
    try {
      const nextAt = new Date(deps.now().getTime() + SUBSCRIPTION_RETRY_MS);
      if (
        await deps.store.claimDueSubscriptionReconciliation(row, dueAt, nextAt)
      ) {
        await deps.projector.reconcileUserSubscription({
          userId: row.userId,
          environment: deps.environment,
        });
      }
    } catch (error) {
      deps.logger.warn('Paddle subscription reconciliation failed', {
        environment: deps.environment,
        failure: errorKind(error),
      });
    }
  }
}

async function reconcileDueCheckouts(
  deps: ResolvedWorkerDeps,
  rows: readonly PaddleCheckoutIntent[],
  dueAt: Date,
  signal?: AbortSignal,
): Promise<void> {
  for (const row of rows) {
    if (signal?.aborted) {
      return;
    }
    try {
      const delay = row.confirmationPending
        ? CHECKOUT_PENDING_RETRY_MS
        : MAX_RETRY_MS;
      const nextAt = new Date(deps.now().getTime() + delay);
      if (
        await deps.store.claimDueCheckoutIntentReconciliation(
          row,
          dueAt,
          nextAt,
        )
      ) {
        const transactionId = row.transactionId;
        await deps.projector.reconcileUserSubscription({
          userId: row.userId,
          environment: deps.environment,
          ...(transactionId ? { transactionId } : {}),
        });
      }
    } catch (error) {
      deps.logger.warn('Paddle checkout reconciliation failed', {
        environment: deps.environment,
        failure: errorKind(error),
      });
    }
  }
}

export async function runBillingWorkerTick(
  deps: BillingWorkerDeps,
  signal?: AbortSignal,
): Promise<void> {
  const resolved: ResolvedWorkerDeps = {
    environment: deps.environment,
    store: deps.store,
    projector: deps.projector,
    logger: deps.logger,
    now: deps.now ?? (() => new Date()),
  };
  await drainPaddleInbox(resolved, signal);
  if (signal?.aborted) {
    return;
  }
  const dueAt = resolved.now();
  const [subscriptions, checkouts] = await Promise.all([
    resolved.store.listDueSubscriptionReconciliations(
      dueAt,
      RECONCILIATION_LIMIT,
      resolved.environment,
    ),
    resolved.store.listDueCheckoutIntentReconciliations(
      dueAt,
      RECONCILIATION_LIMIT,
      resolved.environment,
    ),
  ]);
  await reconcileDueSubscriptions(resolved, subscriptions, dueAt, signal);
  await reconcileDueCheckouts(resolved, checkouts, dueAt, signal);
}

async function waitForNextPoll(signal: AbortSignal): Promise<void> {
  try {
    await sleep(POLL_INTERVAL_MS, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) {
      throw error;
    }
  }
}

export async function startBillingWorker(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const config = loadConfig(env);
  const { environment } = requirePaddleEnvironment(config.paddle);
  const factory = createLoggerFactory({
    level: config.logLevel,
    environment: config.logEnv,
    version: config.appVersion,
    transports: [createConsoleTransport()],
  });
  const logger = factory.create();
  const databaseUrl =
    config.sandboxPayments?.serviceDatabaseUrl ?? config.serviceDatabaseUrl;
  const pool = createServicePool(databaseUrl, config.dbQueryTimeoutMs, {
    max: config.serviceDbPoolMax,
    connectionTimeoutMillis: config.dbConnectionTimeoutMs,
  });
  pool.on('error', () => {
    logger.warn('Paddle worker database connection failed', { environment });
  });
  const store = new PgPaddleStore(pool);
  const projector = createPaddleProjector({ config: config.paddle, store });
  const controller = new AbortController();
  const stop = (): void => {
    controller.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    logger.info('Paddle billing worker started', { environment });
    while (!controller.signal.aborted) {
      try {
        await runBillingWorkerTick(
          { environment, store, projector, logger },
          controller.signal,
        );
      } catch (error) {
        logger.warn('Paddle worker poll failed', {
          environment,
          failure: errorKind(error),
        });
      }
      await waitForNextPoll(controller.signal);
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    try {
      await pool.end();
    } finally {
      await factory.shutdown();
    }
  }
}

if (import.meta.main) {
  try {
    await startBillingWorker();
  } catch (error) {
    const message =
      error instanceof ConfigError || error instanceof HttpError
        ? error.message
        : 'Paddle billing worker failed';
    console.error(message);
    process.exitCode = 1;
  }
}
