import type pg from 'pg';

import type {
  ServiceReader,
  BillingKeyUsage,
  BillingPeriodTotals,
  BillingTransactionPage,
  User,
  ApiKey,
  Tier,
  CreditBalance,
  CreditTransaction,
  CreditTransactionReason,
  UserSession,
  ResolvedSession,
} from './types.ts';
import { camelizeRow } from '../rows.ts';
import {
  asResolvedSession,
  asUserSession,
  RESOLVED_SESSION_USER_COLUMNS,
  SESSION_COLUMNS_QUALIFIED,
} from './session-row.ts';

const USER_COLUMNS =
  'id, email, tier_id, password_hash, security_version, google_link_revision, full_name, avatar_url, created_at, updated_at';

function asUser(row: Record<string, unknown>): User {
  return {
    id: row.id as string,
    email: row.email as string,
    tierId: (row.tier_id as string | undefined) ?? 'free',
    passwordHash: row.password_hash as string | null,
    securityVersion: Number(row.security_version),
    googleLinkRevision: Number(row.google_link_revision),
    fullName: row.full_name as string | null,
    avatarUrl: row.avatar_url as string | null,
    createdAt: new Date(row.created_at as string),
    updatedAt: new Date(row.updated_at as string),
  };
}

function asApiKey(row: Record<string, unknown>): ApiKey {
  return camelizeRow(row) as unknown as ApiKey;
}

function asTier(row: Record<string, unknown>): Tier {
  return camelizeRow(row) as unknown as Tier;
}

function asCreditBalance(row: Record<string, unknown>): CreditBalance {
  return camelizeRow(row) as unknown as CreditBalance;
}

function asCreditTransaction(row: Record<string, unknown>): CreditTransaction {
  const rawAmountCents = row.amount_cents;
  const amountCents =
    rawAmountCents === null || rawAmountCents === undefined ? null : Number(rawAmountCents);
  const createdAt =
    row.created_at instanceof Date ? row.created_at : new Date(row.created_at as string);
  return {
    id: row.id as string,
    userId: row.user_id as string,
    amount: Number(row.amount),
    amountCents,
    reason: row.reason as CreditTransactionReason,
    referenceId: (row.reference_id as string | null | undefined) ?? null,
    apiKeyId: row.api_key_id as string | null,
    createdAt,
  };
}

export class PgReader implements ServiceReader {
  private readonly client: pg.PoolClient;

  constructor(client: pg.PoolClient) {
    this.client = client;
  }

  async findUserById(id: string): Promise<User | null> {
    const result = await this.client.query(
      `SELECT ${USER_COLUMNS} FROM users WHERE id = $1`,
      [id]
    );
    return result.rows[0] ? asUser(result.rows[0]) : null;
  }

  async findUserByEmail(email: string): Promise<User | null> {
    const result = await this.client.query(
      `SELECT ${USER_COLUMNS} FROM users WHERE email = $1`,
      [email]
    );
    return result.rows[0] ? asUser(result.rows[0]) : null;
  }

  async findApiKeyByKeyId(keyId: string): Promise<ApiKey | null> {
    const result = await this.client.query(
      `SELECT id, user_id, key_id, key_type, key_last4, key_hash, is_active, revoked_at, expires_at, created_at, label, description, allowed_ips, allowed_origins, restriction_mode, last_used_at
       FROM api_keys WHERE key_id = $1`,
      [keyId]
    );
    return result.rows[0] ? asApiKey(result.rows[0]) : null;
  }

  async findApiKeysByUserId(userId: string): Promise<ApiKey[]> {
    const result = await this.client.query(
      `SELECT id, user_id, key_id, key_type, key_last4, key_hash, is_active, revoked_at, expires_at, created_at, label, description, allowed_ips, allowed_origins, restriction_mode, last_used_at
       FROM api_keys WHERE user_id = $1 ORDER BY created_at DESC`,
      [userId]
    );
    return result.rows.map(asApiKey);
  }

  async findAllTiers(): Promise<Tier[]> {
    const result = await this.client.query(
      `SELECT id, name, daily_search_cap, monthly_search_cap, credit_per_search, credit_per_batch_query, monthly_price_cents, created_at
       FROM tiers
       ORDER BY CASE id WHEN 'free' THEN 1 WHEN 'paid_starter' THEN 2 WHEN 'paid_pro' THEN 3 ELSE 4 END, id`
    );
    return result.rows.map(asTier);
  }

  async findTierById(id: string): Promise<Tier | null> {
    const result = await this.client.query(
      `SELECT id, name, daily_search_cap, monthly_search_cap, credit_per_search, credit_per_batch_query, monthly_price_cents, created_at
       FROM tiers WHERE id = $1`,
      [id]
    );
    return result.rows[0] ? asTier(result.rows[0]) : null;
  }

  async findCreditBalanceByUserId(userId: string): Promise<CreditBalance | null> {
    return this.getCreditBalance(userId);
  }

  async getCreditBalance(userId: string): Promise<CreditBalance | null> {
    const result = await this.client.query(
      `SELECT user_id, balance, updated_at FROM credit_balances WHERE user_id = $1`,
      [userId]
    );
    return result.rows[0] ? asCreditBalance(result.rows[0]) : null;
  }

  async createCreditBalance(userId: string): Promise<CreditBalance> {
    const result = await this.client.query(
      `INSERT INTO credit_balances (user_id, balance, updated_at)
       VALUES ($1, 0, now())
       ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
       RETURNING user_id, balance, updated_at`,
      [userId]
    );
    return asCreditBalance(result.rows[0]);
  }

  async addCreditTransaction(
    userId: string,
    amount: number,
    reason: CreditTransactionReason,
    referenceId: string | null,
    amountCents: number | null = null
  ): Promise<CreditTransaction> {
    const result = await this.client.query(
      `INSERT INTO credit_transactions (user_id, amount, reason, reference_id, amount_cents)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, user_id, amount, amount_cents, reason, reference_id, api_key_id, created_at`,
      [userId, amount, reason, referenceId, amountCents]
    );
    return asCreditTransaction(result.rows[0]);
  }

  async findCreditTransactionsByUserId(userId: string, limit: number): Promise<CreditTransaction[]> {
    return this.findCreditTransactionsByUser(userId, limit, 0);
  }

  async findCreditTransactionsByUser(
    userId: string,
    limit: number,
    offset: number
  ): Promise<CreditTransaction[]> {
    const result = await this.client.query(
      `SELECT id, user_id, amount, amount_cents, reason, reference_id, api_key_id, created_at
       FROM credit_transactions WHERE user_id = $1
       ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    );
    return result.rows.map(asCreditTransaction);
  }

  async summarizeBillingPeriod(
    userId: string,
    start: Date,
    end: Date
  ): Promise<BillingPeriodTotals> {
    const result = await this.client.query(
      `SELECT
         COALESCE(SUM(ABS(amount)) FILTER (WHERE reason = 'api_call'), 0) AS credits_used,
         COALESCE(SUM(amount_cents) FILTER (WHERE reason IN ('topup', 'mock_topup', 'x402_topup')), 0) AS money_spent_cents,
         COALESCE(BOOL_OR(amount_cents IS NULL) FILTER (WHERE reason IN ('topup', 'mock_topup', 'x402_topup')), false) AS has_unpriced_purchases
       FROM credit_transactions
       WHERE user_id = $1 AND created_at >= $2 AND created_at < $3`,
      [userId, start, end]
    );
    const row = result.rows[0] as Record<string, unknown>;
    return {
      creditsUsed: Number(row.credits_used),
      moneySpentCents: Number(row.money_spent_cents),
      hasUnpricedPurchases: row.has_unpriced_purchases === true,
    };
  }

  async readBillingKeyUsage(userId: string, start: Date, end: Date): Promise<BillingKeyUsage[]> {
    const result = await this.client.query(
      `SELECT k.id, k.key_id, k.label, k.key_type, k.is_active, k.revoked_at, k.created_at,
              k.last_used_at, COALESCE(usage.calls_count, 0)::int AS calls_count,
              COALESCE(usage.credits_used, 0)::int AS credits_used
       FROM api_keys k
       LEFT JOIN (
         SELECT api_key_id, COUNT(*) AS calls_count, SUM(ABS(amount)) AS credits_used
         FROM credit_transactions
         WHERE user_id = $1 AND reason = 'api_call' AND api_key_id IS NOT NULL
           AND created_at >= $2 AND created_at < $3
         GROUP BY api_key_id
       ) usage ON usage.api_key_id = k.id
       WHERE k.user_id = $1
       ORDER BY k.created_at DESC, k.id DESC`,
      [userId, start, end]
    );
    return result.rows.map((row) => camelizeRow(row) as unknown as BillingKeyUsage);
  }

  /**
   * Counts and pages in one statement so both share a single snapshot. The
   * left join keeps the exact total visible when the offset lands past the
   * last row, in which case the page columns come back null.
   */
  async readBillingTransactionPage(
    userId: string,
    start: Date,
    end: Date,
    limit: number,
    offset: number
  ): Promise<BillingTransactionPage> {
    const result = await this.client.query(
      `WITH filtered AS (
         SELECT id, user_id, amount, amount_cents, reason, reference_id, api_key_id, created_at
         FROM credit_transactions
         WHERE user_id = $1 AND created_at >= $2 AND created_at < $3
       ),
       total AS (
         SELECT COUNT(*) AS total FROM filtered
       ),
       page AS (
         SELECT * FROM filtered
         ORDER BY created_at DESC, id DESC
         LIMIT $4 OFFSET $5
       )
       SELECT total.total AS total, page.*
       FROM total
       LEFT JOIN page ON true
       ORDER BY page.created_at DESC NULLS LAST, page.id DESC NULLS LAST`,
      [userId, start, end, limit, offset]
    );
    const rows = result.rows as Array<Record<string, unknown>>;
    const total = Number(rows[0]?.total ?? 0);
    const transactions = rows
      .filter((row) => row.id !== null && row.id !== undefined)
      .map(asCreditTransaction);
    return { total, transactions };
  }

  async findSessionBySecretDigest(secretDigest: string, now: Date): Promise<ResolvedSession | null> {
    const result = await this.client.query(
      `SELECT ${SESSION_COLUMNS_QUALIFIED}, ${RESOLVED_SESSION_USER_COLUMNS}
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.secret_digest = $1
         AND s.revoked_at IS NULL
         AND s.idle_expires_at > $2
         AND s.absolute_expires_at > $2
         AND s.security_version = u.security_version
       LIMIT 1`,
      [secretDigest, now]
    );
    return result.rows[0] ? asResolvedSession(result.rows[0]) : null;
  }

  async findSessionByIdForUser(id: string, userId: string): Promise<UserSession | null> {
    const result = await this.client.query(
      `SELECT ${SESSION_COLUMNS_QUALIFIED}
       FROM user_sessions s
       WHERE s.id = $1 AND s.user_id = $2`,
      [id, userId]
    );
    return result.rows[0] ? asUserSession(result.rows[0]) : null;
  }

  async findLiveSessionsByUserId(userId: string, now: Date): Promise<UserSession[]> {
    const result = await this.client.query(
      `SELECT ${SESSION_COLUMNS_QUALIFIED}
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.user_id = $1
         AND s.revoked_at IS NULL
         AND s.idle_expires_at > $2
         AND s.absolute_expires_at > $2
         AND s.security_version = u.security_version
       ORDER BY s.last_activity_at DESC, s.id DESC`,
      [userId, now]
    );
    return result.rows.map(asUserSession);
  }
}
