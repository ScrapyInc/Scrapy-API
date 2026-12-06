import type pg from 'pg';

import { HttpError } from '../../http/errors.ts';
import type { Logger } from '../../logger/types.ts';
import type {
  ServiceReader,
  ServiceStore,
  User,
  ApiKey,
  CreditBalance,
  CreditMutationResult,
  CreditDeductionResult,
  CreditTransaction,
  CreditTransactionReason,
  MockPaymentOutcome,
  MockPaymentRequest,
  MockPaymentResult,
} from './types.ts';
import { PgReader } from './reader.ts';
import { camelizeRow } from '../rows.ts';

function asUser(row: Record<string, unknown>): User {
  return {
    id: row.id as string,
    email: row.email as string,
    tierId: (row.tier_id as string | undefined) ?? 'free',
    passwordHash: row.password_hash as string,
    refreshTokenHash: row.refresh_token_hash as string | null,
    refreshTokenExpiresAt: row.refresh_token_expires_at ? new Date(row.refresh_token_expires_at as string) : null,
    createdAt: new Date(row.created_at as string),
    updatedAt: new Date(row.updated_at as string),
  };
}

function asApiKey(row: Record<string, unknown>): ApiKey {
  return camelizeRow(row) as unknown as ApiKey;
}

function asCreditBalance(row: Record<string, unknown>): CreditBalance {
  return camelizeRow(row) as unknown as CreditBalance;
}

function asCreditTransaction(row: Record<string, unknown>): CreditTransaction {
  return camelizeRow(row) as unknown as CreditTransaction;
}

export class PgServiceStore implements ServiceStore {
  private readonly pool: pg.Pool;
  private readonly logger: Logger;

  constructor(pool: pg.Pool, logger: Logger) {
    this.pool = pool;
    this.logger = logger;
  }

  async withSnapshot<T>(fn: (reader: ServiceReader) => Promise<T>): Promise<T> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const result = await fn(new PgReader(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  async createUser(email: string, passwordHash: string): Promise<User> {
    const result = await this.pool.query(
      `INSERT INTO users (email, password_hash) VALUES ($1, $2)
       RETURNING id, email, tier_id, password_hash, refresh_token_hash, refresh_token_expires_at, created_at, updated_at`,
      [email, passwordHash]
    );
    return asUser(result.rows[0]);
  }

  async createApiKey(
    userId: string,
    keyId: string,
    keyType: 'live' | 'test',
    keyLast4: string,
    keyHash: string,
    expiresAt: Date | null
  ): Promise<ApiKey> {
    const result = await this.pool.query(
      `INSERT INTO api_keys (user_id, key_id, key_type, key_last4, key_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, user_id, key_id, key_type, key_last4, key_hash, is_active, revoked_at, expires_at, created_at, allowed_ips, allowed_origins, restriction_mode`,
      [userId, keyId, keyType, keyLast4, keyHash, expiresAt]
    );
    return asApiKey(result.rows[0]);
  }

  async revokeApiKey(keyId: string): Promise<void> {
    await this.pool.query(
      `UPDATE api_keys SET is_active = false, revoked_at = now() WHERE key_id = $1`,
      [keyId]
    );
  }

  async updateRefreshToken(userId: string, refreshTokenHash: string, expiresAt: Date): Promise<void> {
    await this.pool.query(
      `UPDATE users SET refresh_token_hash = $1, refresh_token_expires_at = $2, updated_at = now() WHERE id = $3`,
      [refreshTokenHash, expiresAt, userId]
    );
  }

  async createCreditTransaction(
    userId: string,
    amount: number,
    reason: CreditTransactionReason,
    referenceId: string | null
  ): Promise<CreditTransaction> {
    const result = await this.pool.query(
      `INSERT INTO credit_transactions (user_id, amount, reason, reference_id)
       VALUES ($1, $2, $3, $4)
       RETURNING id, user_id, amount, reason, reference_id, created_at`,
      [userId, amount, reason, referenceId]
    );
    return asCreditTransaction(result.rows[0]);
  }

  async updateCreditBalance(userId: string, amount: number): Promise<CreditBalance> {
    const result = await this.pool.query(
      `INSERT INTO credit_balances (user_id, balance, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (user_id) DO UPDATE SET
         balance = credit_balances.balance + EXCLUDED.balance,
         updated_at = now()
       RETURNING user_id, balance, updated_at`,
      [userId, amount]
    );
    return asCreditBalance(result.rows[0]);
  }

  /**
   * Applies one balance change and its ledger entry in a single transaction.
   * The balance row is locked first, so concurrent changes for the same user
   * serialize and an idempotent replay cannot be recorded twice.
   */
  async applyCreditTransaction(
    userId: string,
    amount: number,
    reason: CreditTransactionReason,
    referenceId: string | null
  ): Promise<CreditMutationResult> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      // Ensure the row exists so SELECT ... FOR UPDATE has something to lock.
      await client.query(
        `INSERT INTO credit_balances (user_id, balance, updated_at)
         VALUES ($1, 0, now())
         ON CONFLICT (user_id) DO NOTHING`,
        [userId]
      );

      const balance = await client.query(
        `SELECT balance FROM credit_balances WHERE user_id = $1 FOR UPDATE`,
        [userId]
      );
      const previousBalance = Number(balance.rows[0]?.balance ?? 0);

      if (referenceId !== null) {
        const duplicate = await client.query(
          `SELECT id FROM credit_transactions
           WHERE user_id = $1 AND reason = $2 AND reference_id = $3 LIMIT 1`,
          [userId, reason, referenceId]
        );
        if (duplicate.rows.length > 0) {
          throw new HttpError(409, 'DUPLICATE_TRANSACTION', 'This transaction was already applied');
        }
      }

      const transaction = await client.query(
        `INSERT INTO credit_transactions (user_id, amount, reason, reference_id)
         VALUES ($1, $2, $3, $4)
         RETURNING id, user_id, amount, reason, reference_id, created_at`,
        [userId, amount, reason, referenceId]
      );

      const updated = await client.query(
        `UPDATE credit_balances SET balance = balance + $2, updated_at = now()
         WHERE user_id = $1
         RETURNING user_id, balance, updated_at`,
        [userId, amount]
      );

      await client.query('COMMIT');

      return {
        transaction: asCreditTransaction(transaction.rows[0]),
        previousBalance,
        newBalance: Number(updated.rows[0]?.balance ?? previousBalance + amount),
      };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  /**
   * Settles a metered API call. The balance row is locked before the balance
   * check, and the request id makes replays a no-op instead of a second charge.
   */
  async deductCreditsWithLedger(
    userId: string,
    amount: number,
    referenceId: string
  ): Promise<CreditDeductionResult> {
    if (!Number.isFinite(amount) || amount < 0) {
      throw new HttpError(500, 'INTERNAL_ERROR', 'Invalid metering cost');
    }

    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      await client.query(
        `INSERT INTO credit_balances (user_id, balance, updated_at)
         VALUES ($1, 0, now())
         ON CONFLICT (user_id) DO NOTHING`,
        [userId]
      );

      const balance = await client.query(
        `SELECT balance FROM credit_balances WHERE user_id = $1 FOR UPDATE`,
        [userId]
      );
      const previousBalance = Number(balance.rows[0]?.balance ?? 0);

      const duplicate = await client.query(
        `SELECT id FROM credit_transactions
         WHERE user_id = $1 AND reason = 'api_call' AND reference_id = $2 LIMIT 1`,
        [userId, referenceId]
      );
      if (duplicate.rows.length > 0) {
        await client.query('COMMIT');
        return { newBalance: previousBalance, duplicate: true };
      }

      if (previousBalance < amount) {
        throw new HttpError(409, 'INSUFFICIENT_CREDITS', 'Insufficient credits at settlement');
      }

      await client.query(
        `INSERT INTO credit_transactions (user_id, amount, reason, reference_id)
         VALUES ($1, $2, 'api_call', $3)`,
        [userId, -amount, referenceId]
      );

      const updated = await client.query(
        `UPDATE credit_balances SET balance = balance - $2, updated_at = now()
         WHERE user_id = $1
         RETURNING user_id, balance, updated_at`,
        [userId, amount]
      );
      await client.query('COMMIT');

      return {
        newBalance: Number(updated.rows[0]?.balance ?? previousBalance - amount),
        duplicate: false,
      };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  /**
   * Applies one sandbox payment attempt in a single transaction. The balance row
   * is locked first, so a concurrent replay cannot grant the same reference twice.
   */
  async applyMockPayment(request: MockPaymentRequest): Promise<MockPaymentResult> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      await client.query(
        `INSERT INTO credit_balances (user_id, balance, updated_at)
         VALUES ($1, 0, now())
         ON CONFLICT (user_id) DO NOTHING`,
        [request.userId]
      );
      const balance = await client.query(
        `SELECT balance FROM credit_balances WHERE user_id = $1 FOR UPDATE`,
        [request.userId]
      );
      const currentBalance = Number(balance.rows[0]?.balance ?? 0);

      const previous = await client.query(
        `SELECT pack_id, credits, status, previous_balance, new_balance
         FROM sandbox_payments WHERE user_id = $1 AND reference_id = $2`,
        [request.userId, request.referenceId]
      );
      const existing = previous.rows[0];
      if (existing) {
        if (
          existing.pack_id !== request.packId ||
          Number(existing.credits) !== request.credits
        ) {
          throw new HttpError(
            409,
            'PAYMENT_REFERENCE_CONFLICT',
            'Reference was already used for a different pack'
          );
        }
        const outcome = existing.status as MockPaymentOutcome;
        const priorResult: MockPaymentResult = {
          outcome,
          referenceId: request.referenceId,
          packId: request.packId,
          creditsAdded: Number(existing.credits),
          previousBalance:
            existing.previous_balance === null ? currentBalance : Number(existing.previous_balance),
          newBalance:
            existing.new_balance === null ? currentBalance : Number(existing.new_balance),
        };
        await client.query('COMMIT');
        return priorResult;
      }

      await client.query(
        `INSERT INTO sandbox_payments (user_id, reference_id, pack_id, credits, status)
         VALUES ($1, $2, $3, $4, $5)`,
        [request.userId, request.referenceId, request.packId, request.credits, request.outcome]
      );

      if (request.outcome !== 'approved') {
        await client.query('COMMIT');
        return {
          outcome: request.outcome,
          referenceId: request.referenceId,
          packId: request.packId,
          creditsAdded: request.credits,
          previousBalance: currentBalance,
          newBalance: currentBalance,
        };
      }

      await client.query(
        `INSERT INTO credit_transactions (user_id, amount, reason, reference_id)
         VALUES ($1, $2, 'x402_topup', $3)`,
        [request.userId, request.credits, `mock:${request.referenceId}`]
      );
      const updated = await client.query(
        `UPDATE credit_balances SET balance = balance + $2, updated_at = now()
         WHERE user_id = $1
         RETURNING balance`,
        [request.userId, request.credits]
      );
      const newBalance = Number(updated.rows[0]?.balance ?? currentBalance + request.credits);
      await client.query(
        `UPDATE sandbox_payments SET previous_balance = $1, new_balance = $2
         WHERE user_id = $3 AND reference_id = $4`,
        [currentBalance, newBalance, request.userId, request.referenceId]
      );

      await client.query('COMMIT');
      return {
        outcome: 'approved',
        referenceId: request.referenceId,
        packId: request.packId,
        creditsAdded: request.credits,
        previousBalance: currentBalance,
        newBalance,
      };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  private fail(started: number, connected: boolean, error: unknown): never {
    const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
    this.logger.error('Service database operation failed', {
      phase: connected ? 'query' : 'connect',
      databaseCode: typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'UNKNOWN',
      databaseMs: Date.now() - started,
    });
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, 'UNAVAILABLE', 'Database unavailable', undefined, 5);
  }
}