import type {
  PaddleEnvironment,
  PaddleProviderStatus,
} from '../db/service/types.ts';

const origins: Record<PaddleEnvironment, string> = {
  sandbox: 'https://sandbox-api.paddle.com',
  live: 'https://api.paddle.com',
};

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

export type PaddleTransactionStatus =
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

interface PaddleCustomer {
  id: string;
  email: string;
  status: 'active' | 'archived';
  custom_data: Record<string, unknown> | null;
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

interface PaddlePreviewTransaction {
  details: {
    totals: { balance: string; grand_total: string; currency_code: string };
  };
}

interface PaddleSubscriptionPreview {
  customer_id: string;
  next_billed_at: string | null;
  immediate_transaction: PaddlePreviewTransaction | null;
  next_transaction: PaddlePreviewTransaction | null;
  recurring_transaction_details: PaddlePreviewTransaction['details'] | null;
}

interface PaddlePortalSession {
  customer_id: string;
  urls: {
    general: { overview: string };
    subscriptions?: {
      id: string;
      update_subscription_payment_method?: string;
      cancel_subscription: string;
    }[];
  };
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
    path: string,
    method: 'GET' | 'POST' | 'PATCH' = 'GET',
    body?: object,
  ): Promise<T> {
    const { data } = await request(path, method, body);
    if (typeof data !== 'object' || data === null || Array.isArray(data))
      throw new Error('Invalid Paddle response');
    return data as T;
  }

  return {
    environment,
    getSubscription: (id: string) =>
      one<PaddleSubscription>(resourcePath('subscriptions', id, 'sub_')),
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
        if (!Array.isArray(data)) throw new Error('Invalid Paddle response');
        subscriptions.push(...(data as PaddleSubscription[]));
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
      one<PaddleTransaction>(resourcePath('transactions', id, 'txn_')),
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
      if (!Array.isArray(data)) throw new Error('Invalid Paddle response');
      return data as PaddleTransaction[];
    },
    createCustomer: (body: {
      email: string;
      custom_data?: Record<string, unknown>;
    }) => one<PaddleCustomer>('/customers', 'POST', body),
    getCustomer: (id: string) =>
      one<PaddleCustomer>(resourcePath('customers', id, 'ctm_')),
    createTransaction: (body: CreateTransaction) =>
      one<PaddleTransaction>('/transactions', 'POST', body),
    previewSubscriptionUpdate: (id: string, body: PaddleSubscriptionUpdate) =>
      one<PaddleSubscriptionPreview>(
        `${resourcePath('subscriptions', id, 'sub_')}/preview`,
        'PATCH',
        body,
      ),
    updateSubscription: (id: string, body: PaddleSubscriptionUpdate) =>
      one<PaddleSubscription>(
        resourcePath('subscriptions', id, 'sub_'),
        'PATCH',
        body,
      ),
    cancelSubscription: (
      id: string,
      body: { effective_from: 'immediately' | 'next_billing_period' },
    ) =>
      one<PaddleSubscription>(
        `${resourcePath('subscriptions', id, 'sub_')}/cancel`,
        'POST',
        body,
      ),
    createCustomerPortalSession: (id: string, subscriptionIds?: string[]) =>
      one<PaddlePortalSession>(
        `${resourcePath('customers', id, 'ctm_')}/portal-sessions`,
        'POST',
        {
          subscription_ids: subscriptionIds,
        },
      ),
  };
}

export type PaddleHttpClient = ReturnType<typeof createPaddleHttpClient>;
