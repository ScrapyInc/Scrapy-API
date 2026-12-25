import { z } from 'zod';

import type {
  PaddleEnvironment,
  PaddleProviderStatus,
} from '../db/service/types.ts';

const origins: Record<PaddleEnvironment, string> = {
  sandbox: 'https://sandbox-api.paddle.com',
  live: 'https://api.paddle.com',
};

const PaddleBillingPeriodSchema = z.object({
  starts_at: z.string(),
  ends_at: z.string(),
});

const PaddleItemSchema = z.object({
  price: z.object({ id: z.string() }),
  quantity: z.number(),
  trial_dates: PaddleBillingPeriodSchema.nullable().optional(),
});

const PaddleProviderStatusSchema = z.enum([
  'active',
  'trialing',
  'past_due',
  'paused',
  'canceled',
]);

const PaddleScheduledChangeSchema = z.object({
  action: z.enum(['cancel', 'pause', 'resume']),
  effective_at: z.string(),
});

const PaddleCustomDataSchema = z.record(z.string(), z.unknown()).nullable();

const PaddleSubscriptionSchema = z.object({
  id: z.string(),
  customer_id: z.string(),
  status: PaddleProviderStatusSchema,
  items: z.array(PaddleItemSchema),
  current_billing_period: PaddleBillingPeriodSchema.nullable(),
  scheduled_change: PaddleScheduledChangeSchema.nullable(),
  canceled_at: z.string().nullable(),
  next_billed_at: z.string().nullable(),
  custom_data: PaddleCustomDataSchema,
});

const PaddleTransactionStatusSchema = z.enum([
  'draft',
  'ready',
  'billed',
  'paid',
  'completed',
  'canceled',
  'past_due',
]);

const PaddleTransactionOriginSchema = z.enum([
  'api',
  'web',
  'subscription_charge',
  'subscription_payment_method_change',
  'subscription_recurring',
  'subscription_update',
]);

const PaddleTransactionSchema = z.object({
  id: z.string(),
  customer_id: z.string().nullable(),
  subscription_id: z.string().nullable(),
  status: PaddleTransactionStatusSchema,
  origin: PaddleTransactionOriginSchema,
  items: z.array(PaddleItemSchema),
  billing_period: PaddleBillingPeriodSchema.nullable(),
  payments: z.array(z.object({ status: z.string(), created_at: z.string() })),
  custom_data: PaddleCustomDataSchema,
  checkout: z.object({ url: z.string() }).nullable(),
  updated_at: z.string(),
});

const PaddleCustomerSchema = z.object({
  id: z.string(),
  email: z.string(),
  status: z.enum(['active', 'archived']),
  custom_data: PaddleCustomDataSchema,
});

const PaddlePreviewTransactionDetailsSchema = z.object({
  totals: z.object({
    balance: z.string(),
    grand_total: z.string(),
    currency_code: z.string(),
  }),
});

const PaddlePreviewTransactionSchema = z.object({
  details: PaddlePreviewTransactionDetailsSchema,
});

const PaddleSubscriptionPreviewSchema = z.object({
  customer_id: z.string(),
  next_billed_at: z.string().nullable(),
  immediate_transaction: PaddlePreviewTransactionSchema.nullable(),
  next_transaction: PaddlePreviewTransactionSchema.nullable(),
  recurring_transaction_details:
    PaddlePreviewTransactionDetailsSchema.nullable(),
});

const PaddlePortalSessionSchema = z.object({
  customer_id: z.string(),
  urls: z.object({
    general: z.object({ overview: z.string() }),
    subscriptions: z
      .array(
        z.object({
          id: z.string(),
          update_subscription_payment_method: z.string().optional(),
          cancel_subscription: z.string(),
        }),
      )
      .optional(),
  }),
});

const PaddleSubscriptionsArraySchema = z.array(PaddleSubscriptionSchema);
const PaddleTransactionsArraySchema = z.array(PaddleTransactionSchema);

function decodePaddleData<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new Error('Invalid Paddle response');
  }
  return parsed.data;
}

export interface PaddleBillingPeriod {
  starts_at: string;
  ends_at: string;
}

interface PaddleItem {
  price: { id: string };
  quantity: number;
  trial_dates?: PaddleBillingPeriod | null;
}

export interface PaddleSubscription {
  id: string;
  customer_id: string;
  status: PaddleProviderStatus;
  items: PaddleItem[];
  current_billing_period: PaddleBillingPeriod | null;
  scheduled_change: {
    action: 'cancel' | 'pause' | 'resume';
    effective_at: string;
  } | null;
  canceled_at: string | null;
  next_billed_at: string | null;
  custom_data: Record<string, unknown> | null;
}

type PaddleTransactionStatus =
  'draft' | 'ready' | 'billed' | 'paid' | 'completed' | 'canceled' | 'past_due';
export type PaddleTransactionOrigin =
  | 'api'
  | 'web'
  | 'subscription_charge'
  | 'subscription_payment_method_change'
  | 'subscription_recurring'
  | 'subscription_update';

export interface PaddleTransaction {
  id: string;
  customer_id: string | null;
  subscription_id: string | null;
  status: PaddleTransactionStatus;
  origin: PaddleTransactionOrigin;
  items: PaddleItem[];
  billing_period: PaddleBillingPeriod | null;
  payments: { status: string; created_at: string }[];
  custom_data: Record<string, unknown> | null;
  checkout: { url: string } | null;
  updated_at: string;
}

interface PaddlePriceItem {
  price_id: string;
  quantity: number;
}

interface CreateTransaction {
  customer_id: string;
  items: PaddlePriceItem[];
  collection_mode?: 'automatic';
  custom_data?: Record<string, unknown>;
}

export interface PaddleSubscriptionUpdate {
  items?: PaddlePriceItem[];
  proration_billing_mode?:
    | 'prorated_immediately'
    | 'full_immediately'
    | 'prorated_next_billing_period'
    | 'full_next_billing_period'
    | 'do_not_bill';
  on_payment_failure?: 'prevent_change' | 'apply_change';
  scheduled_change?: null;
  custom_data?: Record<string, unknown> | null;
}

interface TransactionFilters {
  after?: string;
  customer_id?: string;
  subscription_id?: string;
  status?: PaddleTransactionStatus;
  origin?: PaddleTransactionOrigin;
  per_page?: number;
}

export class PaddleHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Paddle request failed with HTTP ${status}`);
    this.name = 'PaddleHttpError';
    this.status = status;
  }
}

function resourcePath(resource: string, id: string, prefix: string): string {
  if (
    !id.startsWith(prefix) ||
    !/^[a-z0-9_]+$/.test(id) ||
    id.length === prefix.length
  ) {
    throw new Error('Invalid Paddle resource ID');
  }
  return `/${resource}/${id}`;
}

export function createPaddleHttpClient(
  environment: PaddleEnvironment,
  apiKey: string,
  {
    fetch: send = globalThis.fetch,
    timeoutMs = 7000,
  }: { fetch?: typeof fetch; timeoutMs?: number } = {},
) {
  const origin = origins[environment];
  if (!origin || !apiKey.trim())
    throw new Error('Invalid Paddle HTTP configuration');

  async function request(
    path: string,
    method: 'GET' | 'POST' | 'PATCH',
    body?: object,
    query?: URLSearchParams,
  ): Promise<{
    data: unknown;
    meta?: { pagination?: { has_more?: boolean; next?: string } };
  }> {
    const url = new URL(path, origin);
    if (query) url.search = query.toString();
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await send(url, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Paddle-Version': '1',
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal,
      });
    } catch {
      throw new Error(
        signal.aborted
          ? 'Paddle request timed out'
          : 'Paddle request could not be sent',
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new PaddleHttpError(response.status);
    }
    let envelope: unknown;
    try {
      envelope = await response.json();
    } catch {
      throw new Error(
        signal.aborted ? 'Paddle request timed out' : 'Invalid Paddle response',
      );
    }
    if (
      typeof envelope !== 'object' ||
      envelope === null ||
      !('data' in envelope)
    ) {
      throw new Error('Invalid Paddle response');
    }
    return envelope;
  }

  async function one<T>(
    schema: z.ZodType<T>,
    path: string,
    method: 'GET' | 'POST' | 'PATCH' = 'GET',
    body?: object,
  ): Promise<T> {
    const { data } = await request(path, method, body);
    return decodePaddleData(schema, data);
  }

  return {
    environment,
    getSubscription: (id: string) =>
      one(PaddleSubscriptionSchema, resourcePath('subscriptions', id, 'sub_')),
    async listSubscriptionsByCustomer(
      customerId: string,
    ): Promise<PaddleSubscription[]> {
      const query = new URLSearchParams({
        customer_id: customerId,
        order_by: 'id[DESC]',
        per_page: '50',
      });
      const subscriptions: PaddleSubscription[] = [];
      const cursors = new Set<string>();
      for (;;) {
        const { data, meta } = await request(
          '/subscriptions',
          'GET',
          undefined,
          query,
        );
        subscriptions.push(
          ...decodePaddleData(PaddleSubscriptionsArraySchema, data),
        );
        if (!meta?.pagination?.has_more) return subscriptions;
        const next = meta.pagination.next;
        const cursor =
          typeof next === 'string'
            ? URL.parse(next)?.searchParams.get('after')
            : null;
        if (!cursor || cursors.has(cursor))
          throw new Error('Invalid Paddle pagination');
        cursors.add(cursor);
        query.set('after', cursor);
      }
    },
    getTransaction: (id: string) =>
      one(PaddleTransactionSchema, resourcePath('transactions', id, 'txn_')),
    async listTransactions(
      filters: TransactionFilters,
    ): Promise<PaddleTransaction[]> {
      const query = new URLSearchParams({
        order_by: 'id[DESC]',
        per_page: '30',
      });
      for (const [key, value] of Object.entries(filters)) {
        if (value !== undefined) query.set(key, String(value));
      }
      const { data } = await request('/transactions', 'GET', undefined, query);
      return decodePaddleData(PaddleTransactionsArraySchema, data);
    },
    createCustomer: (body: {
      email: string;
      custom_data?: Record<string, unknown>;
    }) => one(PaddleCustomerSchema, '/customers', 'POST', body),
    getCustomer: (id: string) =>
      one(PaddleCustomerSchema, resourcePath('customers', id, 'ctm_')),
    createTransaction: (body: CreateTransaction) =>
      one(PaddleTransactionSchema, '/transactions', 'POST', body),
    previewSubscriptionUpdate: (id: string, body: PaddleSubscriptionUpdate) =>
      one(
        PaddleSubscriptionPreviewSchema,
        `${resourcePath('subscriptions', id, 'sub_')}/preview`,
        'PATCH',
        body,
      ),
    updateSubscription: (id: string, body: PaddleSubscriptionUpdate) =>
      one(
        PaddleSubscriptionSchema,
        resourcePath('subscriptions', id, 'sub_'),
        'PATCH',
        body,
      ),
    cancelSubscription: (
      id: string,
      body: { effective_from: 'immediately' | 'next_billing_period' },
    ) =>
      one(
        PaddleSubscriptionSchema,
        `${resourcePath('subscriptions', id, 'sub_')}/cancel`,
        'POST',
        body,
      ),
    createCustomerPortalSession: (id: string, subscriptionIds?: string[]) =>
      one(
        PaddlePortalSessionSchema,
        `${resourcePath('customers', id, 'ctm_')}/portal-sessions`,
        'POST',
        {
          subscription_ids: subscriptionIds,
        },
      ),
  };
}

export type PaddleHttpClient = ReturnType<typeof createPaddleHttpClient>;
