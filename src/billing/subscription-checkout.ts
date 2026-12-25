import { randomUUID } from 'node:crypto';

import type { PaddleConfig, PaddleEnvConfig } from '../config.ts';
import type { PaddleStore } from '../db/service/paddle-store.ts';
import type {
  PaddleCheckoutIntent,
  PaddleDowngrade,
  PaddleDowngradeStatus,
  PaddleEnvironment,
  PaddleProviderStatus,
  PaddleUpgrade,
  PaddleUpgradeStatus,
  ServiceStore,
  Tier,
  User,
  UserSubscription,
} from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';
import {
  createPaddleHttpClient,
  type PaddleHttpClient,
  PaddleHttpError,
  type PaddleTransaction,
} from './paddle-http.ts';
import {
  assertPaddleEnvironment,
  type PaddlePaidTier,
  paddlePriceForTier,
  requirePaddleEnvironment,
} from './paddle-prices.ts';
import {
  createPaddleProjector,
  PaddleProjectionConflictError,
} from './paddle-projection.ts';
import {
  createPaddleReader,
  PADDLE_CHECKOUT_REFERENCE,
  type PaddleReader,
} from './paddle-reader.ts';

const CHECKOUT_IDLE_RECONCILE_MS = 15 * 60_000;
const CHECKOUT_VERIFY_RECONCILE_MS = 15_000;
const RESET_CREATE_ATTEMPT_STATUSES = new Set([400, 401, 403, 404, 422, 429]);
const PAID_TIERS: readonly PaddlePaidTier[] = ['paid_starter', 'paid_pro'];
const FALLBACK_TIER_INFO: Record<
  PaddlePaidTier,
  { name: string; monthlyPriceCents: number }
> = {
  paid_starter: { name: 'Starter', monthlyPriceCents: 1000 },
  paid_pro: { name: 'Pro', monthlyPriceCents: 8000 },
};

type SubscriptionStatus = 'none' | PaddleProviderStatus;

interface PendingDowngradeView {
  target_tier_id: PaddlePaidTier;
  effective_at: string;
  status: PaddleDowngradeStatus;
}

interface UpgradeStateView {
  id: string;
  status: PaddleUpgradeStatus;
  due_now_cents: number;
  next_total_cents: number;
  recurring_total_cents: number;
  expires_at: string;
}

interface AvailableTierView {
  tier_id: PaddlePaidTier;
  name: string;
  monthly_price_cents: number;
}

interface OpenIntentView {
  intent_id: string;
  tier_id: PaddlePaidTier;
  transaction_id: string | null;
  confirmation_pending: boolean;
}

interface CheckoutOptionsView {
  enabled: boolean;
  environment: PaddleEnvironment | null;
  available_tiers: AvailableTierView[];
  open_intent: OpenIntentView | null;
}

export interface SubscriptionView {
  tier_id: string;
  status: SubscriptionStatus;
  environment: PaddleEnvironment | null;
  paid_from: string | null;
  paid_through: string | null;
  access_until: string | null;
  cancellation_at: string | null;
  pending_downgrade: PendingDowngradeView | null;
  upgrade_state: UpgradeStateView | null;
  checkout_options: CheckoutOptionsView;
  portal_available: boolean;
}

export interface CheckoutStartResult {
  environment: PaddleEnvironment;
  client_token: string;
  transaction_id: string;
  intent_id: string;
}

export interface CheckoutVerifyInput {
  intentId?: string;
  transactionId?: string;
}

export interface SubscriptionViewDeps {
  config: PaddleConfig;
  paddleStore: Pick<
    PaddleStore,
    | 'getSubscriptionByUserId'
    | 'getOpenCheckoutIntent'
    | 'getDowngradeByUserId'
    | 'getUpgradeByUserId'
  >;
  serviceStore: Pick<ServiceStore, 'withSnapshot'>;
  now?: () => Date;
}

export type SubscriptionPaddleHttpClient = Pick<
  PaddleHttpClient,
  | 'environment'
  | 'createCustomer'
  | 'createTransaction'
  | 'getTransaction'
  | 'listTransactions'
  | 'getSubscription'
  | 'listSubscriptionsByCustomer'
>;

export type SubscriptionPaddleProjector = ReturnType<
  typeof createPaddleProjector
>;

export interface SubscriptionCheckoutServiceDeps {
  config: PaddleConfig;
  paddleStore: PaddleStore;
  serviceStore: Pick<ServiceStore, 'withSnapshot'>;
  logger: Pick<Logger, 'warn'>;
  paddleHttp?: SubscriptionPaddleHttpClient;
  paddleReader?: PaddleReader;
  paddleProjector?: SubscriptionPaddleProjector;
  now?: () => Date;
}

export interface SubscriptionCheckoutService {
  getSubscription(userId: string): Promise<SubscriptionView>;
  startCheckout(
    user: Pick<User, 'id' | 'email'>,
    tierId: PaddlePaidTier,
  ): Promise<CheckoutStartResult>;
  verifyCheckout(
    userId: string,
    input: CheckoutVerifyInput,
  ): Promise<SubscriptionView>;
}

interface ActivePaddleEnv extends PaddleEnvConfig {
  environment: PaddleEnvironment;
}

function getActivePaddleEnv(config: PaddleConfig): ActivePaddleEnv | null {
  const active = config.checkoutEnvironment;
  if (!config.subscriptionsEnabled || !active) return null;
  const settings = config[active];
  if (
    !settings?.apiKey.trim() ||
    !settings.clientToken.trim() ||
    !settings.webhookSecret.trim() ||
    !settings.starterPriceId.trim() ||
    !settings.proPriceId.trim() ||
    settings.starterPriceId.trim() === settings.proPriceId.trim()
  ) {
    return null;
  }
  return { ...settings, environment: active };
}

function resolveTierForPriceSafe(
  config: PaddleConfig,
  environment: PaddleEnvironment,
  priceId: string | null,
): PaddlePaidTier | null {
  if (!priceId) return null;
  const envConfig = config[environment];
  if (!envConfig) return null;
  if (priceId === envConfig.starterPriceId) return 'paid_starter';
  if (priceId === envConfig.proPriceId) return 'paid_pro';
  return null;
}

function hasActiveSubscription(
  subscription: UserSubscription | null,
  now: Date,
): boolean {
  if (!subscription || subscription.providerStatus === null) return false;
  if (subscription.providerStatus === 'canceled') {
    return subscription.accessUntil !== null && now < subscription.accessUntil;
  }
  return true;
}

function toPendingDowngradeView(
  config: PaddleConfig,
  subscription: UserSubscription | null,
  downgrade: PaddleDowngrade | null,
): PendingDowngradeView | null {
  if (!downgrade || downgrade.status === 'closed') return null;
  if (
    subscription?.subscriptionId &&
    downgrade.subscriptionId !== subscription.subscriptionId
  ) {
    return null;
  }
  const resolvedTier = resolveTierForPriceSafe(
    config,
    downgrade.environment,
    downgrade.targetPriceId,
  );
  const targetTierId = resolvedTier ?? 'paid_starter';
  return {
    target_tier_id: targetTierId,
    effective_at: downgrade.effectiveAt.toISOString(),
    status: downgrade.status,
  };
}

function toUpgradeStateView(
  subscription: UserSubscription | null,
  upgrade: PaddleUpgrade | null,
): UpgradeStateView | null {
  if (!upgrade) return null;
  if (
    subscription?.subscriptionId &&
    upgrade.subscriptionId !== subscription.subscriptionId
  ) {
    return null;
  }
  return {
    id: upgrade.id,
    status: upgrade.status,
    due_now_cents: upgrade.dueNowCents,
    next_total_cents: upgrade.nextTotalCents,
    recurring_total_cents: upgrade.recurringTotalCents,
    expires_at: upgrade.expiresAt.toISOString(),
  };
}

function toOpenIntentView(
  config: PaddleConfig,
  openIntent: PaddleCheckoutIntent | null,
): OpenIntentView | null {
  if (!openIntent) return null;
  const tierId = resolveTierForPriceSafe(
    config,
    openIntent.environment,
    openIntent.priceId,
  );
  if (!tierId) return null;
  return {
    intent_id: openIntent.id,
    tier_id: tierId,
    transaction_id: openIntent.transactionId,
    confirmation_pending: openIntent.confirmationPending,
  };
}

function toAvailableTiers(tiers: readonly Tier[]): AvailableTierView[] {
  const byId = new Map(tiers.map((tier) => [tier.id, tier]));
  return PAID_TIERS.map((tierId) => {
    const tier = byId.get(tierId);
    const fallback = FALLBACK_TIER_INFO[tierId];
    return {
      tier_id: tierId,
      name: tier?.name ?? fallback.name,
      monthly_price_cents:
        tier?.monthlyPriceCents ?? fallback.monthlyPriceCents,
    };
  });
}

export async function buildSubscriptionView(
  userId: string,
  deps: SubscriptionViewDeps,
): Promise<SubscriptionView> {
  const currentTime = deps.now ? deps.now() : new Date();
  const [subscription, openIntent, downgrade, upgrade, snapshot] =
    await Promise.all([
      deps.paddleStore.getSubscriptionByUserId(userId),
      deps.paddleStore.getOpenCheckoutIntent(userId),
      deps.paddleStore.getDowngradeByUserId(userId),
      deps.paddleStore.getUpgradeByUserId(userId),
      deps.serviceStore.withSnapshot(async (reader) => {
        const [user, tiers] = await Promise.all([
          reader.findUserById(userId),
          reader.findAllTiers(),
        ]);
        return { user, tiers };
      }),
    ]);

  const userTierId = snapshot.user?.tierId ?? 'free';
  const tierId = subscription?.tierId ?? userTierId;
  const activeEnv = getActivePaddleEnv(deps.config);
  const subscriptionEnvMatches =
    !subscription?.environment ||
    subscription.environment === activeEnv?.environment;
  const intentEnvMatches =
    !openIntent || openIntent.environment === activeEnv?.environment;
  const canCheckout =
    activeEnv !== null &&
    subscriptionEnvMatches &&
    intentEnvMatches &&
    !hasActiveSubscription(subscription, currentTime);

  const portalAvailable = Boolean(
    activeEnv &&
      subscription?.customerId &&
      subscription.environment === activeEnv.environment,
  );

  return {
    tier_id: tierId,
    status: subscription?.providerStatus ?? 'none',
    environment: subscription?.environment ?? null,
    paid_from: subscription?.paidFrom?.toISOString() ?? null,
    paid_through: subscription?.paidThrough?.toISOString() ?? null,
    access_until: subscription?.accessUntil?.toISOString() ?? null,
    cancellation_at: subscription?.cancellationAt?.toISOString() ?? null,
    pending_downgrade: toPendingDowngradeView(
      deps.config,
      subscription,
      downgrade,
    ),
    upgrade_state: toUpgradeStateView(subscription, upgrade),
    checkout_options: {
      enabled: activeEnv !== null,
      environment: activeEnv?.environment ?? null,
      available_tiers: canCheckout ? toAvailableTiers(snapshot.tiers) : [],
      open_intent: toOpenIntentView(deps.config, openIntent),
    },
    portal_available: portalAvailable,
  };
}

function errorKind(error: unknown): string {
  if (error instanceof PaddleHttpError) return `paddle_http_${error.status}`;
  if (error instanceof PaddleProjectionConflictError)
    return 'projection_conflict';
  return 'unexpected_error';
}

function singlePriceId(items: PaddleTransaction['items']): string | null {
  if (!Array.isArray(items) || items.length !== 1 || items[0]?.quantity !== 1)
    return null;
  const priceId = items[0].price.id;
  return typeof priceId === 'string' ? priceId : null;
}

function validateCheckoutScope(
  subscription: UserSubscription | null,
  intent: PaddleCheckoutIntent | null,
  environment: PaddleEnvironment,
  now: Date,
): void {
  assertPaddleEnvironment(subscription?.environment, environment);
  assertPaddleEnvironment(intent?.environment, environment);
  if (hasActiveSubscription(subscription, now)) {
    throw new HttpError(
      409,
      'SUBSCRIPTION_ALREADY_ACTIVE',
      'An active subscription already exists for this account',
    );
  }
  if (intent?.confirmationPending) {
    throw new HttpError(
      409,
      'CHECKOUT_CONFIRMATION_PENDING',
      'A checkout payment is already pending confirmation',
    );
  }
}

function isCheckoutTransactionOpen(
  status: PaddleTransaction['status'],
): boolean {
  return status === 'draft' || status === 'ready';
}

export function createSubscriptionCheckoutService(
  deps: SubscriptionCheckoutServiceDeps,
): SubscriptionCheckoutService {
  const currentTime = deps.now ?? (() => new Date());
  let cachedHttp: SubscriptionPaddleHttpClient | undefined;
  let cachedProjector: SubscriptionPaddleProjector | undefined;

  function getHttpClient(
    activeEnv: ActivePaddleEnv,
  ): SubscriptionPaddleHttpClient {
    if (deps.paddleHttp) {
      assertPaddleEnvironment(
        deps.paddleHttp.environment,
        activeEnv.environment,
      );
      return deps.paddleHttp;
    }
    if (!cachedHttp || cachedHttp.environment !== activeEnv.environment) {
      cachedHttp = createPaddleHttpClient(
        activeEnv.environment,
        activeEnv.apiKey,
      );
    }
    return cachedHttp;
  }

  function getProjector(
    activeEnv: ActivePaddleEnv,
  ): SubscriptionPaddleProjector {
    if (deps.paddleProjector) return deps.paddleProjector;
    if (!cachedProjector) {
      const reader =
        deps.paddleReader ??
        createPaddleReader(deps.config, getHttpClient(activeEnv));
      cachedProjector = createPaddleProjector({
        config: deps.config,
        store: deps.paddleStore,
        reader,
        now: currentTime,
      });
    }
    return cachedProjector;
  }

  async function findOrInspectExistingTransaction(
    http: SubscriptionPaddleHttpClient,
    intent: PaddleCheckoutIntent,
  ): Promise<PaddleTransaction | null> {
    if (intent.transactionId) {
      return http.getTransaction(intent.transactionId);
    }
    if (!intent.createAttemptedAt || !intent.customerId) {
      return null;
    }
    const rows = await http.listTransactions({
      customer_id: intent.customerId,
      origin: 'api',
    });
    const match = rows.find(
      (row) =>
        row.customer_id === intent.customerId &&
        singlePriceId(row.items) === intent.priceId &&
        row.custom_data?.[PADDLE_CHECKOUT_REFERENCE] ===
          intent.providerReference,
    );
    return match ?? null;
  }

  async function resolveCustomerId(
    http: SubscriptionPaddleHttpClient,
    activeEnv: ActivePaddleEnv,
    user: Pick<User, 'id' | 'email'>,
    existingCustomerId: string | null,
  ): Promise<string> {
    if (existingCustomerId) return existingCustomerId;
    try {
      const customer = await http.createCustomer({
        email: user.email,
        custom_data: { user_id: user.id },
      });
      if (typeof customer.id !== 'string' || !customer.id.startsWith('ctm_')) {
        throw new Error('Invalid Paddle customer response');
      }
      return customer.id;
    } catch (error) {
      deps.logger.warn('Paddle customer creation failed', {
        environment: activeEnv.environment,
        failure: errorKind(error),
      });
      throw new HttpError(
        503,
        'BILLING_PROVIDER_UNAVAILABLE',
        'Checkout is temporarily unavailable. Try again shortly.',
      );
    }
  }

  async function resumeExistingCheckout(
    http: SubscriptionPaddleHttpClient,
    activeEnv: ActivePaddleEnv,
    userId: string,
    initialIntent: PaddleCheckoutIntent,
    priceId: string,
  ): Promise<CheckoutStartResult | null> {
    let existingTxn: PaddleTransaction | null;
    try {
      existingTxn = await findOrInspectExistingTransaction(http, initialIntent);
    } catch (error) {
      deps.logger.warn('Paddle checkout transaction inspection failed', {
        environment: activeEnv.environment,
        failure: errorKind(error),
      });
      throw new HttpError(
        503,
        'BILLING_PROVIDER_UNAVAILABLE',
        'Checkout is temporarily unavailable. Try again shortly.',
      );
    }
    if (!existingTxn) {
      return null;
    }
    if (existingTxn.status === 'canceled') {
      await deps.paddleStore.closeCheckoutIntent(
        userId,
        initialIntent.id,
        currentTime(),
      );
      return null;
    }
    if (!isCheckoutTransactionOpen(existingTxn.status)) {
      await deps.paddleStore.updateCheckoutIntent(userId, initialIntent.id, {
        transactionId: existingTxn.id,
        confirmationPending: true,
        reconcileAt: currentTime(),
      });
      throw new HttpError(
        409,
        'CHECKOUT_CONFIRMATION_PENDING',
        'A checkout payment is already pending confirmation',
      );
    }
    if (initialIntent.priceId !== priceId) {
      return null;
    }
    if (!initialIntent.transactionId) {
      await deps.paddleStore.updateCheckoutIntent(userId, initialIntent.id, {
        transactionId: existingTxn.id,
      });
    }
    return {
      environment: activeEnv.environment,
      client_token: activeEnv.clientToken,
      transaction_id: existingTxn.id,
      intent_id: initialIntent.id,
    };
  }

  async function lockOrCreateCheckoutIntent(
    userId: string,
    environment: PaddleEnvironment,
    priceId: string,
    customerId: string,
  ): Promise<PaddleCheckoutIntent> {
    return deps.paddleStore.withUserSubscriptionLock(
      userId,
      async (lockedSub, lockedStore) => {
        const lockedNow = currentTime();
        const lockedIntent = await lockedStore.getOpenCheckoutIntent(userId);
        validateCheckoutScope(lockedSub, lockedIntent, environment, lockedNow);
        if (lockedIntent) {
          if (lockedIntent.priceId === priceId) {
            if (!lockedIntent.customerId) {
              const patched = await lockedStore.updateCheckoutIntent(
                userId,
                lockedIntent.id,
                { customerId },
              );
              return patched ?? lockedIntent;
            }
            return lockedIntent;
          }
          await lockedStore.closeCheckoutIntent(
            userId,
            lockedIntent.id,
            lockedNow,
          );
        }
        const created = await lockedStore.createCheckoutIntent({
          userId,
          environment,
          priceId,
          providerReference: randomUUID(),
          customerId,
          reconcileAt: new Date(
            lockedNow.getTime() + CHECKOUT_IDLE_RECONCILE_MS,
          ),
        });
        if (created) {
          return created;
        }
        const raced = await lockedStore.getOpenCheckoutIntent(userId);
        if (!raced) {
          throw new HttpError(
            503,
            'BILLING_PROVIDER_UNAVAILABLE',
            'Checkout could not be initialized. Try again shortly.',
          );
        }
        validateCheckoutScope(lockedSub, raced, environment, lockedNow);
        return raced;
      },
    );
  }

  async function createCheckoutTransaction(
    http: SubscriptionPaddleHttpClient,
    activeEnv: ActivePaddleEnv,
    userId: string,
    intent: PaddleCheckoutIntent,
    intentCustomerId: string,
  ): Promise<PaddleTransaction> {
    try {
      return await http.createTransaction({
        customer_id: intentCustomerId,
        items: [{ price_id: intent.priceId, quantity: 1 }],
        collection_mode: 'automatic',
        custom_data: {
          user_id: userId,
          intent_id: intent.id,
          [PADDLE_CHECKOUT_REFERENCE]: intent.providerReference,
        },
      });
    } catch (error) {
      if (
        error instanceof PaddleHttpError &&
        RESET_CREATE_ATTEMPT_STATUSES.has(error.status)
      ) {
        await deps.paddleStore.updateCheckoutIntent(userId, intent.id, {
          createAttemptedAt: null,
        });
      }
      deps.logger.warn('Paddle transaction creation failed', {
        environment: activeEnv.environment,
        failure: errorKind(error),
      });
      throw new HttpError(
        503,
        'BILLING_PROVIDER_UNAVAILABLE',
        'Checkout could not be started. Try again shortly.',
      );
    }
  }

  return {
    getSubscription(userId: string): Promise<SubscriptionView> {
      return buildSubscriptionView(userId, {
        config: deps.config,
        paddleStore: deps.paddleStore,
        serviceStore: deps.serviceStore,
        now: currentTime,
      });
    },

    async startCheckout(
      user: Pick<User, 'id' | 'email'>,
      tierId: PaddlePaidTier,
    ): Promise<CheckoutStartResult> {
      const activeEnv = requirePaddleEnvironment(deps.config);
      const priceId = paddlePriceForTier(
        deps.config,
        activeEnv.environment,
        tierId,
      );
      const http = getHttpClient(activeEnv);

      const [initialSub, initialIntent] = await Promise.all([
        deps.paddleStore.getSubscriptionByUserId(user.id),
        deps.paddleStore.getOpenCheckoutIntent(user.id),
      ]);
      validateCheckoutScope(
        initialSub,
        initialIntent,
        activeEnv.environment,
        currentTime(),
      );

      if (initialIntent) {
        const resumed = await resumeExistingCheckout(
          http,
          activeEnv,
          user.id,
          initialIntent,
          priceId,
        );
        if (resumed) {
          return resumed;
        }
      }

      const knownCustomerId =
        initialSub?.customerId ?? initialIntent?.customerId;
      const customerId = await resolveCustomerId(
        http,
        activeEnv,
        user,
        knownCustomerId ?? null,
      );
      const intent = await lockOrCreateCheckoutIntent(
        user.id,
        activeEnv.environment,
        priceId,
        customerId,
      );
      if (intent.transactionId) {
        return {
          environment: activeEnv.environment,
          client_token: activeEnv.clientToken,
          transaction_id: intent.transactionId,
          intent_id: intent.id,
        };
      }

      const intentCustomerId = intent.customerId ?? customerId;
      await deps.paddleStore.updateCheckoutIntent(user.id, intent.id, {
        customerId: intentCustomerId,
        createAttemptedAt: currentTime(),
      });

      const transaction = await createCheckoutTransaction(
        http,
        activeEnv,
        user.id,
        intent,
        intentCustomerId,
      );
      if (transaction.status === 'canceled') {
        await deps.paddleStore.closeCheckoutIntent(
          user.id,
          intent.id,
          currentTime(),
        );
        throw new HttpError(
          503,
          'BILLING_PROVIDER_UNAVAILABLE',
          'Checkout could not be started. Try again shortly.',
        );
      }

      const alreadyPaid = !isCheckoutTransactionOpen(transaction.status);
      const savedNow = currentTime();
      const nextReconcileAt = alreadyPaid
        ? savedNow
        : new Date(savedNow.getTime() + CHECKOUT_IDLE_RECONCILE_MS);
      await deps.paddleStore.updateCheckoutIntent(user.id, intent.id, {
        customerId: intentCustomerId,
        transactionId: transaction.id,
        ...(alreadyPaid ? { confirmationPending: true } : {}),
        reconcileAt: nextReconcileAt,
      });

      if (alreadyPaid) {
        throw new HttpError(
          409,
          'CHECKOUT_CONFIRMATION_PENDING',
          'A checkout payment is already pending confirmation',
        );
      }

      return {
        environment: activeEnv.environment,
        client_token: activeEnv.clientToken,
        transaction_id: transaction.id,
        intent_id: intent.id,
      };
    },

    async verifyCheckout(
      userId: string,
      input: CheckoutVerifyInput,
    ): Promise<SubscriptionView> {
      const activeEnv = requirePaddleEnvironment(deps.config);
      const openIntent = await deps.paddleStore.getOpenCheckoutIntent(userId);
      let reconcileTransactionId: string | undefined;

      if (openIntent) {
        assertPaddleEnvironment(openIntent.environment, activeEnv.environment);
        const intentMatches =
          input.intentId === undefined || openIntent.id === input.intentId;
        const txnMatches =
          input.transactionId === undefined ||
          openIntent.transactionId === null ||
          openIntent.transactionId === input.transactionId;

        if (intentMatches && txnMatches) {
          const verifyNow = currentTime();
          await deps.paddleStore.updateCheckoutIntent(userId, openIntent.id, {
            confirmationPending: true,
            reconcileAt: new Date(
              verifyNow.getTime() + CHECKOUT_VERIFY_RECONCILE_MS,
            ),
          });
          reconcileTransactionId =
            openIntent.transactionId ?? input.transactionId;
        }
      }

      try {
        await getProjector(activeEnv).reconcileUserSubscription({
          userId,
          environment: activeEnv.environment,
          ...(reconcileTransactionId
            ? { transactionId: reconcileTransactionId }
            : {}),
        });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        deps.logger.warn('Immediate checkout verification deferred to worker', {
          environment: activeEnv.environment,
          failure: errorKind(error),
        });
      }

      return buildSubscriptionView(userId, {
        config: deps.config,
        paddleStore: deps.paddleStore,
        serviceStore: deps.serviceStore,
        now: currentTime,
      });
    },
  };
}
