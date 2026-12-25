import type { PaddleConfig } from '../config.ts';
import type {
  PaddleDowngrade,
  PaddleEnvironment,
  PaddleProviderStatus,
} from '../db/service/types.ts';
import type {
  PaddleBillingPeriod,
  PaddleHttpClient,
  PaddleSubscription,
  PaddleTransaction,
  PaddleTransactionOrigin,
} from './paddle-http.ts';
import { createPaddleHttpClient } from './paddle-http.ts';
import type { PaddlePaidTier } from './paddle-prices.ts';
import {
  assertPaddleEnvironment,
  requirePaddleEnvironment,
  tierForPaddlePrice,
} from './paddle-prices.ts';

export const PADDLE_CHECKOUT_REFERENCE = 'scrapy_checkout';
export const PADDLE_DOWNGRADE_REFERENCE = 'scrapy_downgrade';
export const PADDLE_UPGRADE_REFERENCE = 'scrapy_upgrade';

export interface BillingPeriod {
  startsAt: Date;
  endsAt: Date;
}

export interface PaddlePayment {
  id: string;
  tierId: PaddlePaidTier;
  period: BillingPeriod;
}

interface PaddleRenewalFailure {
  id: string;
  tierId: PaddlePaidTier;
  failedAt: Date;
  period: BillingPeriod;
}

export interface PaddlePendingDowngrade {
  requestId: string;
  effectiveAt: Date;
  targetTierId: 'paid_starter';
}

interface CheckoutTransaction {
  id: string;
  customerId: string;
  priceId: string | null;
  reference: string | null;
}

export interface PaddleSubscriptionSnapshot {
  environment: PaddleEnvironment;
  customerId: string;
  subscriptionId: string;
  status: PaddleProviderStatus;
  priceId: string | null;
  tierId: PaddlePaidTier | null;
  billingPeriod: BillingPeriod | null;
  cancellationAt: Date | null;
  scheduledPauseAt: Date | null;
  pendingDowngrade: PaddlePendingDowngrade | null;
  checkout: CheckoutTransaction | null;
  upgradeReference: string | null;
  payments: (PaddlePayment & {
    origin: PaddleTransactionOrigin;
    upgradeReference?: string;
  })[];
  renewalFailures: PaddleRenewalFailure[];
}

export interface PaddleReadScope {
  customerId?: string | null;
  subscriptionId?: string | null;
  transactionId?: string | null;
  checkoutReference?: string;
  downgrade?: PaddleDowngrade | null;
}

const providerStatuses = new Set<PaddleProviderStatus>([
  'active',
  'trialing',
  'past_due',
  'canceled',
  'paused',
]);
const paymentOrigins = new Set<PaddleTransactionOrigin>([
  'api',
  'web',
  'subscription_recurring',
  'subscription_update',
]);

function parseTimestamp(value: string): Date {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/.test(value)
  ) {
    throw new Error('Invalid Paddle timestamp');
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()))
    throw new Error('Invalid Paddle timestamp');
  return date;
}

function parsePeriod(
  period: PaddleBillingPeriod | null | undefined,
): BillingPeriod | null {
  if (period == null) return null;
  const startsAt = parseTimestamp(period.starts_at);
  const endsAt = parseTimestamp(period.ends_at);
  if (endsAt <= startsAt) throw new Error('Invalid Paddle billing period');
  return { startsAt, endsAt };
}

function singlePrice(items: PaddleSubscription['items']): string | null {
  if (!Array.isArray(items))
    throw new Error('Invalid Paddle subscription items');
  if (items.length !== 1 || items[0]?.quantity !== 1) return null;
  const priceId = items[0].price.id;
  if (typeof priceId !== 'string') throw new Error('Invalid Paddle price');
  return priceId;
}

function upgradeItem(
  row: PaddleTransaction,
): { toPriceId: string; fromPriceId: string; reference: string } | null {
  const reference = row.custom_data?.[PADDLE_UPGRADE_REFERENCE];
  if (
    !Array.isArray(row.items) ||
    row.items.length !== 2 ||
    typeof reference !== 'string'
  )
    return null;
  const toPriceId = row.items.find(({ quantity }) => quantity === 1)?.price.id;
  const fromPriceId = row.items.find(({ quantity }) => quantity === -1)?.price
    .id;
  if (!toPriceId || !fromPriceId) return null;
  return { toPriceId, fromPriceId, reference };
}

function matchesCustomer(
  rows: PaddleSubscription[],
  customerId: string,
): PaddleSubscription | null {
  if (rows.some((row) => row.customer_id !== customerId))
    throw new Error('Paddle returned a different customer');
  const open = rows.filter(({ status }) => status !== 'canceled');
  if (open.length > 1)
    throw new Error('Paddle customer has multiple open subscriptions');
  const latest = open[0] ?? rows[0];
  return latest ?? null;
}

function normalizeDowngrade(
  downgrade: PaddleDowngrade | null | undefined,
  subscription: PaddleSubscription,
  environment: PaddleEnvironment,
  priceId: string | null,
  tierId: PaddlePaidTier | null,
): PaddlePendingDowngrade | null {
  if (
    !downgrade ||
    (downgrade.status !== 'confirming' && downgrade.status !== 'scheduled') ||
    downgrade.environment !== environment ||
    downgrade.customerId !== subscription.customer_id ||
    downgrade.subscriptionId !== subscription.id ||
    downgrade.targetPriceId !== priceId ||
    tierId !== 'paid_starter' ||
    subscription.custom_data?.[PADDLE_DOWNGRADE_REFERENCE] !== downgrade.id
  ) {
    return null;
  }
  const nextBilledAt =
    subscription.next_billed_at == null
      ? null
      : parseTimestamp(subscription.next_billed_at);
  const periodEnd = subscription.current_billing_period?.ends_at;
  const boundary =
    nextBilledAt ?? (periodEnd == null ? null : parseTimestamp(periodEnd));
  if (+downgrade.effectiveAt !== boundary?.getTime()) return null;
  return {
    requestId: downgrade.id,
    effectiveAt: downgrade.effectiveAt,
    targetTierId: tierId,
  };
}

function checkoutTransaction(
  transaction: PaddleTransaction,
): CheckoutTransaction | null {
  if (transaction.origin !== 'api' || !transaction.customer_id) return null;
  const reference = transaction.custom_data?.[PADDLE_CHECKOUT_REFERENCE];
  return {
    id: transaction.id,
    customerId: transaction.customer_id,
    priceId: singlePrice(transaction.items),
    reference: typeof reference === 'string' ? reference : null,
  };
}

export function createPaddleReader(
  config: PaddleConfig,
  providedClient?: Pick<
    PaddleHttpClient,
    | 'environment'
    | 'getSubscription'
    | 'listSubscriptionsByCustomer'
    | 'getTransaction'
    | 'listTransactions'
  >,
) {
  const { environment, apiKey } = requirePaddleEnvironment(config);
  assertPaddleEnvironment(providedClient?.environment, environment);
  const client = providedClient ?? createPaddleHttpClient(environment, apiKey);

  async function readTransaction(
    scope: PaddleReadScope,
  ): Promise<PaddleTransaction | null> {
    if (scope.transactionId) {
      const transaction = await client.getTransaction(scope.transactionId);
      if (transaction.id !== scope.transactionId)
        throw new Error('Paddle returned a different transaction');
      return transaction;
    }
    if (!scope.customerId || !scope.checkoutReference) return null;
    const rows = await client.listTransactions({
      customer_id: scope.customerId,
      origin: 'api',
    });
    return (
      rows.find(
        (row) =>
          row.customer_id === scope.customerId &&
          checkoutTransaction(row)?.reference === scope.checkoutReference,
      ) ?? null
    );
  }

  async function loadValidatedSubscription(
    scope: PaddleReadScope,
    transaction: PaddleTransaction | null,
  ): Promise<PaddleSubscription | null> {
    if (
      transaction &&
      ((scope.customerId && scope.customerId !== transaction.customer_id) ||
        (scope.subscriptionId &&
          transaction.subscription_id &&
          scope.subscriptionId !== transaction.subscription_id))
    ) {
      throw new Error(
        'Paddle transaction does not match the requested subscription',
      );
    }
    const subscriptionId = scope.subscriptionId ?? transaction?.subscription_id;
    const customerId = scope.customerId ?? transaction?.customer_id;
    let subscription: PaddleSubscription | null = null;
    if (subscriptionId) {
      subscription = await client.getSubscription(subscriptionId);
      if (subscription.id !== subscriptionId) {
        throw new Error('Paddle returned a different subscription');
      }
    } else if (customerId && !scope.checkoutReference && !scope.transactionId) {
      subscription = matchesCustomer(
        await client.listSubscriptionsByCustomer(customerId),
        customerId,
      );
    }
    if (!subscription) {
      return null;
    }
    if (
      typeof subscription.id !== 'string' ||
      typeof subscription.customer_id !== 'string' ||
      (customerId && subscription.customer_id !== customerId) ||
      !providerStatuses.has(subscription.status)
    ) {
      throw new Error('Invalid Paddle subscription');
    }
    return subscription;
  }

  function resolvePaidTierForRow(row: PaddleTransaction): {
    paidTier: PaddlePaidTier;
    upgrade: ReturnType<typeof upgradeItem>;
  } | null {
    const upgrade =
      row.origin === 'subscription_update' ? upgradeItem(row) : null;
    if (
      row.origin === 'subscription_update' &&
      (!upgrade ||
        tierForPaddlePrice(config, environment, upgrade.fromPriceId) !==
          'paid_starter' ||
        tierForPaddlePrice(config, environment, upgrade.toPriceId) !==
          'paid_pro')
    ) {
      return null;
    }
    const itemPrice = upgrade ? upgrade.toPriceId : singlePrice(row.items);
    const paidTier = tierForPaddlePrice(config, environment, itemPrice);
    if (!paidTier) {
      return null;
    }
    return { paidTier, upgrade };
  }

  function recordTransactionRow(
    row: PaddleTransaction | null,
    subscription: PaddleSubscription,
    billingPeriod: BillingPeriod | null,
    payments: PaddleSubscriptionSnapshot['payments'],
    renewalFailures: PaddleRenewalFailure[],
  ): void {
    if (
      !row ||
      row.customer_id !== subscription.customer_id ||
      row.subscription_id !== subscription.id
    ) {
      return;
    }
    const resolved = resolvePaidTierForRow(row);
    if (!resolved) {
      return;
    }
    const transactionPeriod = parsePeriod(row.billing_period);
    appendPaymentEvent(
      row,
      resolved.paidTier,
      resolved.upgrade,
      transactionPeriod,
      billingPeriod,
      payments,
    );
    appendRenewalFailureEvent(
      row,
      resolved.paidTier,
      transactionPeriod,
      renewalFailures,
    );
  }

  function appendPaymentEvent(
    row: PaddleTransaction,
    paidTier: PaddlePaidTier,
    upgrade: ReturnType<typeof upgradeItem>,
    transactionPeriod: BillingPeriod | null,
    billingPeriod: BillingPeriod | null,
    payments: PaddleSubscriptionSnapshot['payments'],
  ): void {
    if (row.status !== 'completed' || !paymentOrigins.has(row.origin)) {
      return;
    }
    let period = transactionPeriod;
    if (!period && billingPeriod && checkoutTransaction(row)) {
      const completedAt = parseTimestamp(row.updated_at);
      if (
        billingPeriod.startsAt <= completedAt &&
        completedAt < billingPeriod.endsAt
      ) {
        period = billingPeriod;
      }
    }
    if (period && !payments.some(({ id }) => id === row.id)) {
      payments.push({
        id: row.id,
        tierId: paidTier,
        period,
        origin: row.origin,
        upgradeReference: upgrade?.reference,
      });
    }
  }

  function appendRenewalFailureEvent(
    row: PaddleTransaction,
    paidTier: PaddlePaidTier,
    transactionPeriod: BillingPeriod | null,
    renewalFailures: PaddleRenewalFailure[],
  ): void {
    if (
      row.status !== 'past_due' ||
      row.origin !== 'subscription_recurring' ||
      !transactionPeriod ||
      renewalFailures.some(({ id }) => id === row.id)
    ) {
      return;
    }
    const times = row.payments
      .filter(({ status }) => status === 'error')
      .map(({ created_at }) => parseTimestamp(created_at));
    const failedAt = times.length
      ? new Date(Math.min(...times.map(Number)))
      : parseTimestamp(row.updated_at);
    renewalFailures.push({
      id: row.id,
      tierId: paidTier,
      period: transactionPeriod,
      failedAt,
    });
  }

  async function readSubscription(
    scope: PaddleReadScope,
    transaction: PaddleTransaction | null,
  ): Promise<PaddleSubscriptionSnapshot | null> {
    const subscription = await loadValidatedSubscription(scope, transaction);
    if (!subscription) {
      return null;
    }
    const matchingTransaction =
      transaction?.subscription_id === subscription.id &&
      transaction.customer_id === subscription.customer_id
        ? transaction
        : null;
    const priceId = singlePrice(subscription.items);
    const tierId = tierForPaddlePrice(config, environment, priceId);
    const pendingDowngrade = normalizeDowngrade(
      scope.downgrade,
      subscription,
      environment,
      priceId,
      tierId,
    );
    const currentPeriod = parsePeriod(subscription.current_billing_period);
    const trialPeriod =
      subscription.status === 'trialing'
        ? parsePeriod(subscription.items[0]?.trial_dates)
        : null;
    const billingPeriod = trialPeriod ?? currentPeriod;
    const filters = {
      subscription_id: subscription.id,
      customer_id: subscription.customer_id,
    };
    const [completed, failed] = await Promise.all([
      client.listTransactions({ ...filters, status: 'completed' }),
      subscription.status === 'past_due'
        ? client.listTransactions({
            ...filters,
            status: 'past_due',
            origin: 'subscription_recurring',
          })
        : [],
    ]);
    const payments: PaddleSubscriptionSnapshot['payments'] = [];
    const renewalFailures: PaddleRenewalFailure[] = [];
    for (const row of [matchingTransaction, ...completed, ...failed]) {
      recordTransactionRow(
        row,
        subscription,
        billingPeriod,
        payments,
        renewalFailures,
      );
    }
    const upgradeReference =
      subscription.custom_data?.[PADDLE_UPGRADE_REFERENCE];
    const scheduled = subscription.scheduled_change;
    const canceledAt =
      subscription.canceled_at == null
        ? null
        : parseTimestamp(subscription.canceled_at);
    return {
      environment,
      customerId: subscription.customer_id,
      subscriptionId: subscription.id,
      status: subscription.status,
      priceId,
      tierId,
      billingPeriod,
      cancellationAt:
        scheduled?.action === 'cancel'
          ? parseTimestamp(scheduled.effective_at)
          : canceledAt,
      scheduledPauseAt:
        scheduled?.action === 'pause'
          ? parseTimestamp(scheduled.effective_at)
          : null,
      pendingDowngrade,
      checkout:
        matchingTransaction?.status === 'completed'
          ? checkoutTransaction(matchingTransaction)
          : null,
      upgradeReference:
        typeof upgradeReference === 'string' ? upgradeReference : null,
      payments,
      renewalFailures,
    };
  }

  return {
    environment,
    async readSubscription(
      scope: PaddleReadScope,
    ): Promise<PaddleSubscriptionSnapshot | null> {
      return readSubscription(scope, await readTransaction(scope));
    },
    async readCheckout(scope: PaddleReadScope) {
      const transaction = await readTransaction(scope);
      if (transaction?.status === 'canceled') {
        return {
          canceled: checkoutTransaction(transaction),
          subscription: null,
        };
      }
      if (transaction?.status !== 'completed')
        return { canceled: null, subscription: null };
      return {
        canceled: null,
        subscription: await readSubscription(scope, transaction),
      };
    },
  };
}

export type PaddleReader = ReturnType<typeof createPaddleReader>;
