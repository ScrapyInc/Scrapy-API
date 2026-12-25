import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';

import { HttpError } from '../../http/errors.ts';
import {
  PgIntSchema,
  PgNullableTimestampSchema,
  PgTimestampSchema,
  type UnknownPgRow,
} from '../rows.ts';
import type {
  PaddleCheckoutIntent,
  PaddleDowngrade,
  PaddleDowngradeStatus,
  PaddleEnvironment,
  PaddleEventInboxRow,
  PaddleUpgrade,
  PaddleUpgradeStatus,
  UserSubscription,
} from './types.ts';

const PaddleEnvironmentSchema = z.enum(['sandbox', 'live']);
const PaddleProviderStatusSchema = z.enum([
  'active',
  'past_due',
  'canceled',
  'paused',
  'trialing',
]);
const PaddleUpgradeStatusSchema = z.enum([
  'quoted',
  'confirming',
  'declined',
  'failed',
  'completed',
]);
const PaddleDowngradeStatusSchema = z.enum([
  'confirming',
  'scheduled',
  'failed',
  'closed',
]);

const UserSubscriptionRowSchema = z.object({
  userId: z.string(),
  tierId: z.string(),
  environment: PaddleEnvironmentSchema.nullable(),
  customerId: z.string().nullable(),
  subscriptionId: z.string().nullable(),
  providerStatus: PaddleProviderStatusSchema.nullable(),
  paymentId: z.string().nullable(),
  paidTierId: z.string().nullable(),
  paidFrom: PgNullableTimestampSchema,
  paidThrough: PgNullableTimestampSchema,
  accessUntil: PgNullableTimestampSchema,
  cancellationAt: PgNullableTimestampSchema,
  renewalFailureId: z.string().nullable(),
  renewalFailedAt: PgNullableTimestampSchema,
  reconcileAt: PgNullableTimestampSchema,
  projectionVersion: PgIntSchema,
  updatedAt: PgTimestampSchema,
});

const PaddleCheckoutIntentRowSchema = z.object({
  id: z.string(),
  userId: z.string(),
  environment: PaddleEnvironmentSchema,
  priceId: z.string(),
  customerId: z.string().nullable(),
  transactionId: z.string().nullable(),
  providerReference: z.string(),
  createAttemptedAt: PgNullableTimestampSchema,
  confirmationPending: z.boolean(),
  reconcileAt: PgNullableTimestampSchema,
  closedAt: PgNullableTimestampSchema,
  createdAt: PgTimestampSchema,
  updatedAt: PgTimestampSchema,
});

const PaddleUpgradeRowSchema = z.object({
  userId: z.string(),
  id: z.string(),
  environment: PaddleEnvironmentSchema,
  customerId: z.string(),
  subscriptionId: z.string(),
  fromPriceId: z.string(),
  toPriceId: z.string(),
  periodStart: PgTimestampSchema,
  periodEnd: PgTimestampSchema,
  dueNowCents: PgIntSchema,
  nextTotalCents: PgIntSchema,
  recurringTotalCents: PgIntSchema,
  expiresAt: PgTimestampSchema,
  status: PaddleUpgradeStatusSchema,
  createdAt: PgTimestampSchema,
  updatedAt: PgTimestampSchema,
});

const PaddleDowngradeRowSchema = z.object({
  userId: z.string(),
  id: z.string(),
  environment: PaddleEnvironmentSchema,
  customerId: z.string(),
  subscriptionId: z.string(),
  targetPriceId: z.string(),
  effectiveAt: PgTimestampSchema,
  requestedAt: PgTimestampSchema,
  status: PaddleDowngradeStatusSchema,
  updatedAt: PgTimestampSchema,
});

const PaddleEventInboxRowSchema = z.object({
  environment: PaddleEnvironmentSchema,
  eventId: z.string(),
  eventType: z.string(),
  occurredAt: PgTimestampSchema,
  payload: z.record(z.string(), z.unknown()),
  receivedAt: PgTimestampSchema,
  availableAt: PgTimestampSchema,
  attempts: PgIntSchema,
  leaseToken: z.string().nullable(),
  leaseUntil: PgNullableTimestampSchema,
  processedAt: PgNullableTimestampSchema,
});

function decodeRow<T>(schema: z.ZodType<T>, row: unknown): T {
  const parsed = schema.safeParse(row);
  if (!parsed.success) {
    throw new HttpError(
      503,
      'UNAVAILABLE',
      'Database unavailable',
      undefined,
      5,
    );
  }
  return parsed.data;
}

function decodeOptionalRow<T>(schema: z.ZodType<T>, row: unknown): T | null {
  if (row === undefined) {
    return null;
  }
  return decodeRow(schema, row);
}

function decodeRows<T>(schema: z.ZodType<T>, rows: readonly unknown[]): T[] {
  return rows.map((row) => decodeRow(schema, row));
}

export type SubscriptionProjection = Omit<
  UserSubscription,
  'userId' | 'projectionVersion' | 'updatedAt'
>;

export type NewCheckoutIntent = Pick<
  PaddleCheckoutIntent,
  'userId' | 'environment' | 'priceId' | 'providerReference'
> &
  Partial<Pick<PaddleCheckoutIntent, 'customerId' | 'reconcileAt'>>;

export type CheckoutIntentPatch = Partial<
  Pick<
    PaddleCheckoutIntent,
    | 'customerId'
    | 'transactionId'
    | 'createAttemptedAt'
    | 'confirmationPending'
    | 'reconcileAt'
  >
>;

export type NewPaddleUpgrade = Omit<PaddleUpgrade, 'createdAt' | 'updatedAt'>;
export type NewPaddleDowngrade = Omit<
  PaddleDowngrade,
  'requestedAt' | 'updatedAt'
> & { requestedAt?: Date };
export type NewPaddleEvent = Pick<
  PaddleEventInboxRow,
  'environment' | 'eventId' | 'eventType' | 'occurredAt' | 'payload'
> & { availableAt?: Date };

export interface PaddleStore {
  getSubscriptionByUserId(userId: string): Promise<UserSubscription | null>;
  ensureSubscriptionRow(userId: string): Promise<UserSubscription>;
  findSubscriptionByCustomerId(
    environment: PaddleEnvironment,
    customerId: string,
  ): Promise<UserSubscription | null>;
  findSubscriptionBySubscriptionId(
    environment: PaddleEnvironment,
    subscriptionId: string,
  ): Promise<UserSubscription | null>;
  withUserSubscriptionLock<T>(
    userId: string,
    fn: (
      subscription: UserSubscription,
      store: LockedPaddleStore,
    ) => Promise<T>,
  ): Promise<T>;
  applyProjectedSubscription(
    userId: string,
    expectedVersion: number,
    projection: SubscriptionProjection,
  ): Promise<UserSubscription | null>;
  listDueSubscriptionReconciliations(
    now: Date,
    limit: number,
    environment?: PaddleEnvironment,
  ): Promise<UserSubscription[]>;
  claimDueSubscriptionReconciliation(
    row: UserSubscription,
    now: Date,
    nextAt: Date,
  ): Promise<boolean>;
  scheduleSubscriptionReconciliation(userId: string, at: Date): Promise<void>;

  getOpenCheckoutIntent(userId: string): Promise<PaddleCheckoutIntent | null>;
  createCheckoutIntent(
    input: NewCheckoutIntent,
  ): Promise<PaddleCheckoutIntent | null>;
  updateCheckoutIntent(
    userId: string,
    id: string,
    patch: CheckoutIntentPatch,
  ): Promise<PaddleCheckoutIntent | null>;
  closeCheckoutIntent(
    userId: string,
    id: string,
    now: Date,
  ): Promise<PaddleCheckoutIntent | null>;
  listDueCheckoutIntentReconciliations(
    now: Date,
    limit: number,
    environment?: PaddleEnvironment,
  ): Promise<PaddleCheckoutIntent[]>;
  claimDueCheckoutIntentReconciliation(
    row: PaddleCheckoutIntent,
    now: Date,
    nextAt: Date,
  ): Promise<boolean>;

  getUpgradeByUserId(userId: string): Promise<PaddleUpgrade | null>;
  upsertUpgrade(input: NewPaddleUpgrade): Promise<PaddleUpgrade>;
  updateUpgradeStatus(
    userId: string,
    id: string,
    status: PaddleUpgradeStatus,
    expectedStatus?: PaddleUpgradeStatus,
  ): Promise<PaddleUpgrade | null>;
  getDowngradeByUserId(userId: string): Promise<PaddleDowngrade | null>;
  upsertDowngrade(input: NewPaddleDowngrade): Promise<PaddleDowngrade>;
  updateDowngradeStatus(
    userId: string,
    id: string,
    status: PaddleDowngradeStatus,
    expectedStatus?: PaddleDowngradeStatus,
  ): Promise<PaddleDowngrade | null>;

  enqueuePaddleEvent(input: NewPaddleEvent): Promise<{ inserted: boolean }>;
  leaseDuePaddleEvents(
    limit: number,
    leaseToken: string,
    leaseDurationMs: number,
    now: Date,
    environment?: PaddleEnvironment,
  ): Promise<PaddleEventInboxRow[]>;
  markPaddleEventProcessed(
    environment: PaddleEnvironment,
    eventId: string,
    leaseToken: string,
    now: Date,
  ): Promise<boolean>;
  releasePaddleEventForRetry(
    environment: PaddleEnvironment,
    eventId: string,
    leaseToken: string,
    nextAvailableAt: Date,
  ): Promise<boolean>;
}

type LockedPaddleStore = Omit<PaddleStore, 'withUserSubscriptionLock'>;

const SUBSCRIPTION_COLUMNS = `
  user_id AS "userId", tier_id AS "tierId", environment, customer_id AS "customerId",
  subscription_id AS "subscriptionId", provider_status AS "providerStatus",
  payment_id AS "paymentId", paid_tier_id AS "paidTierId", paid_from AS "paidFrom",
  paid_through AS "paidThrough", access_until AS "accessUntil", cancellation_at AS "cancellationAt",
  renewal_failure_id AS "renewalFailureId", renewal_failed_at AS "renewalFailedAt",
  reconcile_at AS "reconcileAt", projection_version AS "projectionVersion", updated_at AS "updatedAt"`;

const CHECKOUT_COLUMNS = `
  id, user_id AS "userId", environment, price_id AS "priceId", customer_id AS "customerId",
  transaction_id AS "transactionId", provider_reference AS "providerReference",
  create_attempted_at AS "createAttemptedAt", confirmation_pending AS "confirmationPending",
  reconcile_at AS "reconcileAt", closed_at AS "closedAt", created_at AS "createdAt", updated_at AS "updatedAt"`;

const UPGRADE_COLUMNS = `
  user_id AS "userId", id, environment, customer_id AS "customerId", subscription_id AS "subscriptionId",
  from_price_id AS "fromPriceId", to_price_id AS "toPriceId", period_start AS "periodStart",
  period_end AS "periodEnd", due_now_cents AS "dueNowCents", next_total_cents AS "nextTotalCents",
  recurring_total_cents AS "recurringTotalCents", expires_at AS "expiresAt", status,
  created_at AS "createdAt", updated_at AS "updatedAt"`;

const DOWNGRADE_COLUMNS = `
  user_id AS "userId", id, environment, customer_id AS "customerId", subscription_id AS "subscriptionId",
  target_price_id AS "targetPriceId", effective_at AS "effectiveAt", requested_at AS "requestedAt",
  status, updated_at AS "updatedAt"`;

export class PgPaddleStore implements PaddleStore {
  private readonly pool: Pool;
  private client?: PoolClient;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  private get db(): Pool | PoolClient {
    return this.client ?? this.pool;
  }

  private async transaction<T>(
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    if (this.client) return fn(this.client);

    const client = await this.pool.connect();
    let discardClient = false;
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discardClient = true;
      }
      throw error;
    } finally {
      client.release(discardClient);
    }
  }

  async getSubscriptionByUserId(
    userId: string,
  ): Promise<UserSubscription | null> {
    const { rows } = await this.db.query<UnknownPgRow>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM user_subscriptions WHERE user_id = $1`,
      [userId],
    );
    return decodeOptionalRow(UserSubscriptionRowSchema, rows[0]);
  }

  private async insertSubscriptionIfMissing(userId: string): Promise<void> {
    await this.db.query(
      `INSERT INTO user_subscriptions (user_id, tier_id)
       SELECT id, tier_id FROM users WHERE id = $1
       ON CONFLICT (user_id) DO NOTHING`,
      [userId],
    );
  }

  async ensureSubscriptionRow(userId: string): Promise<UserSubscription> {
    await this.insertSubscriptionIfMissing(userId);
    const subscription = await this.getSubscriptionByUserId(userId);
    if (!subscription)
      throw new Error('Cannot initialize a subscription for a missing user');
    return subscription;
  }

  async findSubscriptionByCustomerId(
    environment: PaddleEnvironment,
    customerId: string,
  ): Promise<UserSubscription | null> {
    const { rows } = await this.db.query<UnknownPgRow>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM user_subscriptions WHERE environment = $1 AND customer_id = $2`,
      [environment, customerId],
    );
    return decodeOptionalRow(UserSubscriptionRowSchema, rows[0]);
  }

  async findSubscriptionBySubscriptionId(
    environment: PaddleEnvironment,
    subscriptionId: string,
  ): Promise<UserSubscription | null> {
    const { rows } = await this.db.query<UnknownPgRow>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM user_subscriptions WHERE environment = $1 AND subscription_id = $2`,
      [environment, subscriptionId],
    );
    return decodeOptionalRow(UserSubscriptionRowSchema, rows[0]);
  }

  async withUserSubscriptionLock<T>(
    userId: string,
    fn: (
      subscription: UserSubscription,
      store: LockedPaddleStore,
    ) => Promise<T>,
  ): Promise<T> {
    return this.transaction(async (client) => {
      const store = new PgPaddleStore(this.pool);
      store.client = client;
      await store.insertSubscriptionIfMissing(userId);

      const { rows } = await client.query<UnknownPgRow>(
        `SELECT ${SUBSCRIPTION_COLUMNS} FROM user_subscriptions WHERE user_id = $1 FOR UPDATE`,
        [userId],
      );
      if (rows[0] === undefined) {
        throw new Error('Cannot lock a subscription for a missing user');
      }
      return fn(decodeRow(UserSubscriptionRowSchema, rows[0]), store);
    });
  }

  async applyProjectedSubscription(
    userId: string,
    expectedVersion: number,
    projection: SubscriptionProjection,
  ): Promise<UserSubscription | null> {
    return this.transaction(async (client) => {
      const { rows } = await client.query<UnknownPgRow>(
        `UPDATE user_subscriptions
         SET tier_id = $3, environment = $4, customer_id = $5, subscription_id = $6, provider_status = $7,
             payment_id = $8, paid_tier_id = $9, paid_from = $10, paid_through = $11, access_until = $12,
             cancellation_at = $13, renewal_failure_id = $14, renewal_failed_at = $15, reconcile_at = $16,
             projection_version = projection_version + 1, updated_at = now()
         WHERE user_id = $1 AND projection_version = $2
         RETURNING ${SUBSCRIPTION_COLUMNS}`,
        [
          userId,
          expectedVersion,
          projection.tierId,
          projection.environment,
          projection.customerId,
          projection.subscriptionId,
          projection.providerStatus,
          projection.paymentId,
          projection.paidTierId,
          projection.paidFrom,
          projection.paidThrough,
          projection.accessUntil,
          projection.cancellationAt,
          projection.renewalFailureId,
          projection.renewalFailedAt,
          projection.reconcileAt,
        ],
      );
      const subscription = decodeOptionalRow(
        UserSubscriptionRowSchema,
        rows[0],
      );
      if (!subscription) return null;

      const updated = await client.query(
        'UPDATE users SET tier_id = $2, updated_at = now() WHERE id = $1',
        [userId, subscription.tierId],
      );
      if (updated.rowCount !== 1) {
        throw new Error(
          'Subscription projection could not update the user tier',
        );
      }
      return subscription;
    });
  }

  async listDueSubscriptionReconciliations(
    now: Date,
    limit: number,
    environment?: PaddleEnvironment,
  ): Promise<UserSubscription[]> {
    const { rows } = await this.db.query<UnknownPgRow>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM user_subscriptions
       WHERE reconcile_at <= $1 AND ($3::text IS NULL OR environment = $3)
       ORDER BY reconcile_at, user_id LIMIT $2`,
      [now, limit, environment],
    );
    return decodeRows(UserSubscriptionRowSchema, rows);
  }

  async scheduleSubscriptionReconciliation(
    userId: string,
    at: Date,
  ): Promise<void> {
    await this.db.query(
      `UPDATE user_subscriptions SET reconcile_at = LEAST(reconcile_at, $2),
         projection_version = projection_version + 1, updated_at = now()
       WHERE user_id = $1`,
      [userId, at],
    );
  }

  async claimDueSubscriptionReconciliation(
    row: UserSubscription,
    now: Date,
    nextAt: Date,
  ): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE user_subscriptions SET reconcile_at = $4
       WHERE user_id = $1 AND projection_version = $2 AND reconcile_at <= $3`,
      [row.userId, row.projectionVersion, now, nextAt],
    );
    return result.rowCount === 1;
  }

  async getOpenCheckoutIntent(
    userId: string,
  ): Promise<PaddleCheckoutIntent | null> {
    const { rows } = await this.db.query<UnknownPgRow>(
      `SELECT ${CHECKOUT_COLUMNS} FROM paddle_checkout_intents WHERE user_id = $1 AND closed_at IS NULL`,
      [userId],
    );
    return decodeOptionalRow(PaddleCheckoutIntentRowSchema, rows[0]);
  }

  async createCheckoutIntent(
    input: NewCheckoutIntent,
  ): Promise<PaddleCheckoutIntent | null> {
    const { rows } = await this.db.query<UnknownPgRow>(
      `INSERT INTO paddle_checkout_intents (user_id, environment, price_id, provider_reference, customer_id, reconcile_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id) WHERE closed_at IS NULL DO NOTHING
       RETURNING ${CHECKOUT_COLUMNS}`,
      [
        input.userId,
        input.environment,
        input.priceId,
        input.providerReference,
        input.customerId,
        input.reconcileAt,
      ],
    );
    return decodeOptionalRow(PaddleCheckoutIntentRowSchema, rows[0]);
  }

  async updateCheckoutIntent(
    userId: string,
    id: string,
    patch: CheckoutIntentPatch,
  ): Promise<PaddleCheckoutIntent | null> {
    const fields = [
      ['customer_id', patch.customerId],
      ['transaction_id', patch.transactionId],
      ['create_attempted_at', patch.createAttemptedAt],
      ['confirmation_pending', patch.confirmationPending],
      ['reconcile_at', patch.reconcileAt],
    ] as const;
    const values: (string | Date | boolean | null)[] = [userId, id];
    const assignments = ['updated_at = now()'];
    for (const [column, value] of fields) {
      if (value === undefined) continue;
      values.push(value);
      assignments.push(`${column} = $${values.length}`);
    }
    const { rows } = await this.db.query<UnknownPgRow>(
      `UPDATE paddle_checkout_intents SET ${assignments.join(', ')}
       WHERE user_id = $1 AND id = $2 AND closed_at IS NULL RETURNING ${CHECKOUT_COLUMNS}`,
      values,
    );
    return decodeOptionalRow(PaddleCheckoutIntentRowSchema, rows[0]);
  }

  async closeCheckoutIntent(
    userId: string,
    id: string,
    now: Date,
  ): Promise<PaddleCheckoutIntent | null> {
    const { rows } = await this.db.query<UnknownPgRow>(
      `UPDATE paddle_checkout_intents
       SET closed_at = $3, reconcile_at = NULL, updated_at = $3
       WHERE user_id = $1 AND id = $2 AND closed_at IS NULL RETURNING ${CHECKOUT_COLUMNS}`,
      [userId, id, now],
    );
    return decodeOptionalRow(PaddleCheckoutIntentRowSchema, rows[0]);
  }

  async listDueCheckoutIntentReconciliations(
    now: Date,
    limit: number,
    environment?: PaddleEnvironment,
  ): Promise<PaddleCheckoutIntent[]> {
    const { rows } = await this.db.query<UnknownPgRow>(
      `SELECT ${CHECKOUT_COLUMNS} FROM paddle_checkout_intents
       WHERE closed_at IS NULL AND reconcile_at <= $1 AND ($3::text IS NULL OR environment = $3)
       ORDER BY reconcile_at, id LIMIT $2`,
      [now, limit, environment],
    );
    return decodeRows(PaddleCheckoutIntentRowSchema, rows);
  }

  async claimDueCheckoutIntentReconciliation(
    row: PaddleCheckoutIntent,
    now: Date,
    nextAt: Date,
  ): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE paddle_checkout_intents SET reconcile_at = $4
       WHERE user_id = $1 AND id = $2 AND closed_at IS NULL AND reconcile_at <= $3`,
      [row.userId, row.id, now, nextAt],
    );
    return result.rowCount === 1;
  }

  async getUpgradeByUserId(userId: string): Promise<PaddleUpgrade | null> {
    const { rows } = await this.db.query<UnknownPgRow>(
      `SELECT ${UPGRADE_COLUMNS} FROM paddle_upgrades WHERE user_id = $1`,
      [userId],
    );
    return decodeOptionalRow(PaddleUpgradeRowSchema, rows[0]);
  }

  async upsertUpgrade(input: NewPaddleUpgrade): Promise<PaddleUpgrade> {
    const { rows } = await this.db.query<UnknownPgRow>(
      `INSERT INTO paddle_upgrades (
         user_id, id, environment, customer_id, subscription_id, from_price_id, to_price_id,
         period_start, period_end, due_now_cents, next_total_cents, recurring_total_cents, expires_at, status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (user_id) DO UPDATE SET
         id = EXCLUDED.id, environment = EXCLUDED.environment, customer_id = EXCLUDED.customer_id,
         subscription_id = EXCLUDED.subscription_id, from_price_id = EXCLUDED.from_price_id,
         to_price_id = EXCLUDED.to_price_id, period_start = EXCLUDED.period_start, period_end = EXCLUDED.period_end,
         due_now_cents = EXCLUDED.due_now_cents, next_total_cents = EXCLUDED.next_total_cents,
         recurring_total_cents = EXCLUDED.recurring_total_cents, expires_at = EXCLUDED.expires_at,
         status = EXCLUDED.status, updated_at = now(),
         created_at = CASE WHEN paddle_upgrades.id = EXCLUDED.id THEN paddle_upgrades.created_at ELSE EXCLUDED.created_at END
       RETURNING ${UPGRADE_COLUMNS}`,
      [
        input.userId,
        input.id,
        input.environment,
        input.customerId,
        input.subscriptionId,
        input.fromPriceId,
        input.toPriceId,
        input.periodStart,
        input.periodEnd,
        input.dueNowCents,
        input.nextTotalCents,
        input.recurringTotalCents,
        input.expiresAt,
        input.status,
      ],
    );
    if (rows[0] === undefined) {
      throw new Error('Paddle upgrade upsert returned no row');
    }
    return decodeRow(PaddleUpgradeRowSchema, rows[0]);
  }

  async updateUpgradeStatus(
    userId: string,
    id: string,
    status: PaddleUpgradeStatus,
    expectedStatus?: PaddleUpgradeStatus,
  ): Promise<PaddleUpgrade | null> {
    const { rows } = await this.db.query<UnknownPgRow>(
      `UPDATE paddle_upgrades SET status = $3, updated_at = now()
       WHERE user_id = $1 AND id = $2 AND ($4::text IS NULL OR status = $4) RETURNING ${UPGRADE_COLUMNS}`,
      [userId, id, status, expectedStatus],
    );
    return decodeOptionalRow(PaddleUpgradeRowSchema, rows[0]);
  }

  async getDowngradeByUserId(userId: string): Promise<PaddleDowngrade | null> {
    const { rows } = await this.db.query<UnknownPgRow>(
      `SELECT ${DOWNGRADE_COLUMNS} FROM paddle_downgrades WHERE user_id = $1`,
      [userId],
    );
    return decodeOptionalRow(PaddleDowngradeRowSchema, rows[0]);
  }

  async upsertDowngrade(input: NewPaddleDowngrade): Promise<PaddleDowngrade> {
    const { rows } = await this.db.query<UnknownPgRow>(
      `INSERT INTO paddle_downgrades (
         user_id, id, environment, customer_id, subscription_id, target_price_id, effective_at, requested_at, status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, now()), $9)
       ON CONFLICT (user_id) DO UPDATE SET
         id = EXCLUDED.id, environment = EXCLUDED.environment, customer_id = EXCLUDED.customer_id,
         subscription_id = EXCLUDED.subscription_id, target_price_id = EXCLUDED.target_price_id,
         effective_at = EXCLUDED.effective_at,
         requested_at = CASE WHEN paddle_downgrades.id = EXCLUDED.id THEN paddle_downgrades.requested_at
                             ELSE EXCLUDED.requested_at END,
         status = EXCLUDED.status, updated_at = now()
       RETURNING ${DOWNGRADE_COLUMNS}`,
      [
        input.userId,
        input.id,
        input.environment,
        input.customerId,
        input.subscriptionId,
        input.targetPriceId,
        input.effectiveAt,
        input.requestedAt,
        input.status,
      ],
    );
    if (rows[0] === undefined) {
      throw new Error('Paddle downgrade upsert returned no row');
    }
    return decodeRow(PaddleDowngradeRowSchema, rows[0]);
  }

  async updateDowngradeStatus(
    userId: string,
    id: string,
    status: PaddleDowngradeStatus,
    expectedStatus?: PaddleDowngradeStatus,
  ): Promise<PaddleDowngrade | null> {
    const { rows } = await this.db.query<UnknownPgRow>(
      `UPDATE paddle_downgrades SET status = $3, updated_at = now()
       WHERE user_id = $1 AND id = $2 AND ($4::text IS NULL OR status = $4) RETURNING ${DOWNGRADE_COLUMNS}`,
      [userId, id, status, expectedStatus],
    );
    return decodeOptionalRow(PaddleDowngradeRowSchema, rows[0]);
  }

  async enqueuePaddleEvent(
    input: NewPaddleEvent,
  ): Promise<{ inserted: boolean }> {
    const result = await this.db.query(
      `INSERT INTO paddle_event_inbox (environment, event_id, event_type, occurred_at, payload, available_at)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6, now()))
       ON CONFLICT (environment, event_id) DO NOTHING`,
      [
        input.environment,
        input.eventId,
        input.eventType,
        input.occurredAt,
        JSON.stringify(input.payload),
        input.availableAt,
      ],
    );
    return { inserted: result.rowCount === 1 };
  }

  async leaseDuePaddleEvents(
    limit: number,
    leaseToken: string,
    leaseDurationMs: number,
    now: Date,
    environment?: PaddleEnvironment,
  ): Promise<PaddleEventInboxRow[]> {
    const leaseUntil = new Date(now.getTime() + leaseDurationMs);
    if (
      !Number.isSafeInteger(leaseDurationMs) ||
      leaseDurationMs <= 0 ||
      !Number.isFinite(leaseUntil.getTime())
    ) {
      throw new RangeError(
        'Paddle event lease must have a valid, positive duration in milliseconds',
      );
    }

    const { rows } = await this.db.query<UnknownPgRow>(
      `WITH due AS (
         SELECT environment, event_id FROM paddle_event_inbox
         WHERE processed_at IS NULL AND available_at <= $1
           AND (lease_until IS NULL OR lease_until <= $1)
           AND ($5::text IS NULL OR environment = $5)
         ORDER BY available_at, received_at, environment, event_id
         LIMIT $2 FOR UPDATE SKIP LOCKED
       ), leased AS (
         UPDATE paddle_event_inbox AS inbox
         SET lease_token = $3, lease_until = $4, attempts = inbox.attempts + 1
         FROM due WHERE inbox.environment = due.environment AND inbox.event_id = due.event_id
         RETURNING inbox.*
       )
       SELECT environment, event_id AS "eventId", event_type AS "eventType", occurred_at AS "occurredAt",
              payload, received_at AS "receivedAt", available_at AS "availableAt", attempts,
              lease_token AS "leaseToken", lease_until AS "leaseUntil", processed_at AS "processedAt"
       FROM leased ORDER BY available_at, received_at, environment, event_id`,
      [now, limit, leaseToken, leaseUntil, environment],
    );
    return decodeRows(PaddleEventInboxRowSchema, rows);
  }

  async markPaddleEventProcessed(
    environment: PaddleEnvironment,
    eventId: string,
    leaseToken: string,
    now: Date,
  ): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE paddle_event_inbox SET processed_at = $4, lease_token = NULL, lease_until = NULL
       WHERE environment = $1 AND event_id = $2 AND lease_token = $3 AND processed_at IS NULL`,
      [environment, eventId, leaseToken, now],
    );
    return result.rowCount === 1;
  }

  async releasePaddleEventForRetry(
    environment: PaddleEnvironment,
    eventId: string,
    leaseToken: string,
    nextAvailableAt: Date,
  ): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE paddle_event_inbox SET available_at = $4, lease_token = NULL, lease_until = NULL
       WHERE environment = $1 AND event_id = $2 AND lease_token = $3 AND processed_at IS NULL`,
      [environment, eventId, leaseToken, nextAvailableAt],
    );
    return result.rowCount === 1;
  }
}
