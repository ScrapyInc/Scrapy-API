import { randomUUID } from 'node:crypto';

import type { PaddleUpgrade } from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';
import type {
  PaddleHttpClient,
  PaddleSubscriptionUpdate,
} from './paddle-http.ts';
import { assertPaddleEnvironment } from './paddle-prices.ts';
import { PADDLE_UPGRADE_REFERENCE } from './paddle-reader.ts';
import {
  activeChangeScope,
  changeUnavailable,
  createSubscriptionChangeContext,
  isDefinitePaddleRejection,
  type SubscriptionChangeDeps,
  sameChangeScope,
} from './subscription-change.ts';

const QUOTE_LIFETIME_MS = 2 * 60_000;

function staleQuote() {
  return new HttpError(
    409,
    'UPGRADE_QUOTE_STALE',
    'The subscription or quote changed. Request a new upgrade quote.',
  );
}

function upgradeUnavailable() {
  return new HttpError(
    409,
    'UPGRADE_NOT_AVAILABLE',
    'This subscription cannot be upgraded right now',
  );
}

function requireQuote(
  quote: PaddleUpgrade | null,
  id: string,
  now: Date,
): PaddleUpgrade {
  if (quote?.id !== id || quote.status !== 'quoted') throw staleQuote();
  if (quote.expiresAt <= now) {
    throw new HttpError(
      409,
      'UPGRADE_QUOTE_EXPIRED',
      'The upgrade quote expired. Request a new quote.',
    );
  }
  return quote;
}

function usdCents(
  amount: string | undefined,
  currency: string | undefined,
): number {
  if (
    currency !== 'USD' ||
    typeof amount !== 'string' ||
    !/^\d{1,10}$/.test(amount)
  )
    throw changeUnavailable();
  const cents = Number(amount);
  if (cents > 2_147_483_647) throw changeUnavailable();
  return cents;
}

async function readTotals(
  http: PaddleHttpClient,
  scope: PaddleUpgradeScope,
  update: PaddleSubscriptionUpdate,
) {
  let preview: Awaited<
    ReturnType<PaddleHttpClient['previewSubscriptionUpdate']>
  >;
  try {
    preview = await http.previewSubscriptionUpdate(
      scope.subscriptionId,
      update,
    );
  } catch {
    throw changeUnavailable();
  }
  if (preview.customer_id !== scope.customerId) throw changeUnavailable();
  const immediate = preview.immediate_transaction?.details.totals;
  const next = preview.next_transaction?.details.totals;
  const recurring = preview.recurring_transaction_details?.totals;
  const dueNowCents =
    preview.immediate_transaction === null
      ? 0
      : usdCents(immediate?.balance, immediate?.currency_code);
  return {
    dueNowCents,
    nextTotalCents: usdCents(next?.grand_total, next?.currency_code),
    recurringTotalCents: usdCents(
      recurring?.grand_total,
      recurring?.currency_code,
    ),
  };
}

type PaddleUpgradeScope = NonNullable<ReturnType<typeof activeChangeScope>>;

function isConfirming(
  quote: PaddleUpgrade | null,
  scope: PaddleUpgradeScope,
): boolean {
  return quote?.status === 'confirming' && sameChangeScope(quote, scope);
}

function upgradeUpdate(
  quoteId: string,
  priceId: string,
  metadata: Record<string, unknown> | null,
): PaddleSubscriptionUpdate {
  return {
    items: [{ price_id: priceId, quantity: 1 }],
    proration_billing_mode: 'prorated_immediately',
    on_payment_failure: 'prevent_change',
    custom_data: { ...metadata, [PADDLE_UPGRADE_REFERENCE]: quoteId },
  };
}

export function createSubscriptionUpgradeService(deps: SubscriptionChangeDeps) {
  const store = deps.paddleStore;
  const context = createSubscriptionChangeContext(deps);
  const { now, provider } = context;

  return {
    async preview(userId: string) {
      const { http, environment, starterPriceId, proPriceId } = provider();
      const [subscription, existing] = await Promise.all([
        store.getSubscriptionByUserId(userId),
        store.getUpgradeByUserId(userId),
      ]);
      const scope = activeChangeScope(
        subscription,
        environment,
        'paid_starter',
        now(),
      );
      if (!scope || isConfirming(existing, scope)) throw upgradeUnavailable();

      const id = randomUUID();
      const source = await context.readSource(
        http,
        scope,
        starterPriceId,
        upgradeUnavailable,
      );
      const totals = await readTotals(
        http,
        scope,
        upgradeUpdate(id, proPriceId, source.custom_data),
      );
      const quote = await store.withUserSubscriptionLock(
        userId,
        async (current, locked) => {
          const latest = await locked.getUpgradeByUserId(userId);
          const quotedAt = now();
          if (
            !sameChangeScope(
              scope,
              activeChangeScope(current, environment, 'paid_starter', quotedAt),
            ) ||
            isConfirming(latest, scope)
          ) {
            throw staleQuote();
          }
          return locked.upsertUpgrade({
            ...scope,
            ...totals,
            userId,
            id,
            fromPriceId: starterPriceId,
            toPriceId: proPriceId,
            expiresAt: new Date(+quotedAt + QUOTE_LIFETIME_MS),
            status: 'quoted',
          });
        },
      );
      return {
        id: quote.id,
        due_now_cents: quote.dueNowCents,
        next_total_cents: quote.nextTotalCents,
        recurring_total_cents: quote.recurringTotalCents,
        currency: 'USD' as const,
        expires_at: quote.expiresAt.toISOString(),
        renews_at: quote.periodEnd.toISOString(),
      };
    },

    async confirm(userId: string, id: string) {
      const { http, environment, starterPriceId, proPriceId } = provider();
      const [subscription, stored] = await Promise.all([
        store.getSubscriptionByUserId(userId),
        store.getUpgradeByUserId(userId),
      ]);
      const scope = activeChangeScope(
        subscription,
        environment,
        'paid_starter',
        now(),
      );
      const quote = requireQuote(stored, id, now());
      assertPaddleEnvironment(quote.environment, environment);
      if (
        !sameChangeScope(quote, scope) ||
        quote.fromPriceId !== starterPriceId ||
        quote.toPriceId !== proPriceId
      ) {
        throw staleQuote();
      }
      const source = await context.readSource(
        http,
        quote,
        starterPriceId,
        staleQuote,
      );
      const update = upgradeUpdate(quote.id, proPriceId, source.custom_data);
      const totals = await readTotals(http, quote, update);
      if (
        totals.dueNowCents !== quote.dueNowCents ||
        totals.recurringTotalCents !== quote.recurringTotalCents
      ) {
        throw staleQuote();
      }

      await store.withUserSubscriptionLock(userId, async (current, locked) => {
        const latest = await locked.getUpgradeByUserId(userId);
        const claimedAt = now();
        requireQuote(latest, id, claimedAt);
        if (
          !sameChangeScope(
            quote,
            activeChangeScope(current, environment, 'paid_starter', claimedAt),
          ) ||
          !(await locked.updateUpgradeStatus(
            userId,
            id,
            'confirming',
            'quoted',
          ))
        ) {
          throw staleQuote();
        }
        await locked.scheduleSubscriptionReconciliation(userId, claimedAt);
      });

      try {
        await http.updateSubscription(quote.subscriptionId, update);
      } catch (error) {
        if (isDefinitePaddleRejection(error)) {
          await store.updateUpgradeStatus(userId, id, 'failed', 'confirming');
          throw changeUnavailable();
        }
        deps.logger.warn('Paddle upgrade update outcome is unknown', {
          environment,
        });
      }
      return context.reconcile(userId, environment);
    },
  };
}
