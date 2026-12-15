import type pg from 'pg';

import { tryParseEmail } from '../../auth/validation.ts';
import { HttpError } from '../../http/errors.ts';
import type { Logger } from '../../logger/types.ts';
import type {
  AddPasswordInput,
  AddPasswordOutcome,
  ChangePasswordInput,
  ChangePasswordOutcome,
  ClaimGoogleAttemptInput,
  ClaimGoogleAttemptOutcome,
  CompleteGoogleLinkInput,
  CompleteGoogleLinkOutcome,
  CompleteGoogleSignInInput,
  CompleteGoogleSignInOutcome,
  ConsumeGoogleCompletionInput,
  ConsumeGoogleCompletionOutcome,
  CreateGoogleAttemptInput,
  CreateGoogleAttemptOutcome,
  GoogleCompletionProof,
  PublishGoogleCompletionInput,
  PublishGoogleCompletionOutcome,
  ServiceReader,
  ServiceStore,
  UnlinkGoogleInput,
  UnlinkGoogleOutcome,
  User,
  ApiKey,
  ApiKeyMetadata,
  ApiKeyMetadataPatch,
  IssuedApiKeyMaterial,
  RotateOwnedApiKeyOptions,
  RotateOwnedApiKeyResult,
  UpdateOwnedApiKeyMetadataResult,
  CreditBalance,
  CreditMutationResult,
  CreditDeductionResult,
  CreditTransaction,
  CreditTransactionReason,
  MockPaymentOutcome,
  MockPaymentRequest,
  MockPaymentResult,
  NewSession,
  PreAuthContext,
  ResolvedSession,
  SessionRevocationReason,
  SessionRevokeResult,
  SignInOutcome,
  SignInPasswordInput,
  SignupOutcome,
  SignupPasswordInput,
  UserSession,
} from './types.ts';
import { PgReader } from './reader.ts';
import { camelizeRow } from '../rows.ts';
import {
  asResolvedSession,
  asUserSession,
  RESOLVED_SESSION_USER_COLUMNS,
  SESSION_COLUMNS,
  SESSION_COLUMNS_QUALIFIED,
} from './session-row.ts';

const USER_COLUMNS =
  'id, email, tier_id, password_hash, security_version, google_link_revision, full_name, avatar_url, created_at, updated_at';

const INSERT_API_KEY = `INSERT INTO api_keys (user_id, key_id, key_type, key_last4, key_hash, expires_at, label, description)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  RETURNING id, user_id, key_id, key_type, key_last4, key_hash, is_active, revoked_at, expires_at, created_at, label, description, allowed_ips, allowed_origins, restriction_mode, last_used_at`;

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

function assertValidAmountCents(amountCents: number | null): void {
  if (amountCents === null) return;
  if (!Number.isSafeInteger(amountCents) || amountCents < 0) {
    throw new HttpError(500, 'INTERNAL_ERROR', 'Invalid transaction amount in cents');
  }
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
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

  async createUser(email: string, passwordHash: string | null): Promise<User> {
    const result = await this.pool.query(
      `INSERT INTO users (email, password_hash) VALUES ($1, $2)
       RETURNING ${USER_COLUMNS}`,
      [email, passwordHash]
    );
    return asUser(result.rows[0]);
  }

  /**
   * Signup is one transaction: lock and consume the browser context, insert
   * the user (or detect a duplicate), and insert the first session. A failure
   * at any step leaves no user, session, or context change behind.
   */
  async signupWithPassword(input: SignupPasswordInput): Promise<SignupOutcome> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      if (input.contextDigest !== null) {
        const context = await client.query(
          `SELECT 1 FROM pre_auth_contexts
           WHERE secret_digest = $1 AND expires_at > $2
           FOR UPDATE`,
          [input.contextDigest, input.now]
        );
        if (!context.rowCount) {
          await client.query('ROLLBACK');
          return { outcome: 'context_changed' };
        }
      }

      const inserted = await client.query(
        `INSERT INTO users (email, password_hash, full_name)
         VALUES ($1, $2, $3)
         ON CONFLICT (email) DO NOTHING
         RETURNING ${USER_COLUMNS}`,
        [input.email, input.passwordHash, input.fullName]
      );
      if (!inserted.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'email_conflict' };
      }
      const user = asUser(inserted.rows[0]);

      if (input.contextDigest !== null) {
        const consumed = await client.query(
          `DELETE FROM pre_auth_contexts WHERE secret_digest = $1`,
          [input.contextDigest]
        );
        if (!consumed.rowCount) {
          await client.query('ROLLBACK');
          return { outcome: 'context_changed' };
        }
      }

      const session = await client.query(
        `INSERT INTO user_sessions
           (user_id, secret_digest, security_version, sign_in_method, created_at,
            last_activity_at, idle_expires_at, absolute_expires_at, device_label)
         VALUES ($1, $2, $3, 'password', $4, $5, $6, $7, $8)
         RETURNING ${SESSION_COLUMNS}`,
        [
          user.id,
          input.secretDigest,
          user.securityVersion,
          input.now,
          input.now,
          input.idleExpiresAt,
          input.absoluteExpiresAt,
          input.deviceLabel,
        ]
      );

      await client.query('COMMIT');
      return { outcome: 'created', user, session: asUserSession(session.rows[0]) };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  async findUserByEmail(email: string): Promise<User | null> {
    const started = Date.now();
    try {
      const result = await this.pool.query(
        `SELECT ${USER_COLUMNS} FROM users WHERE email = $1`,
        [email]
      );
      return result.rowCount ? asUser(result.rows[0]) : null;
    } catch (error) {
      return this.fail(started, true, error);
    }
  }

  /**
   * Sign-in completes in one transaction: re-lock the context and the user,
   * require the credentials observed before hashing to be unchanged, insert
   * the session, and consume the context.
   */
  async signinWithPassword(input: SignInPasswordInput): Promise<SignInOutcome> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      if (input.contextDigest !== null) {
        const context = await client.query(
          `SELECT 1 FROM pre_auth_contexts
           WHERE secret_digest = $1 AND expires_at > $2
           FOR UPDATE`,
          [input.contextDigest, input.now]
        );
        if (!context.rowCount) {
          await client.query('ROLLBACK');
          return { outcome: 'context_changed' };
        }
      }

      const locked = await client.query(
        `SELECT ${USER_COLUMNS} FROM users WHERE email = $1 FOR UPDATE`,
        [input.email]
      );
      if (!locked.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'credentials_changed' };
      }
      const user = asUser(locked.rows[0]);
      if (
        user.passwordHash !== input.passwordHash ||
        user.securityVersion !== input.securityVersion
      ) {
        await client.query('ROLLBACK');
        return { outcome: 'credentials_changed' };
      }

      const session = await client.query(
        `INSERT INTO user_sessions
           (user_id, secret_digest, security_version, sign_in_method, created_at,
            last_activity_at, idle_expires_at, absolute_expires_at, device_label)
         VALUES ($1, $2, $3, 'password', $4, $5, $6, $7, $8)
         RETURNING ${SESSION_COLUMNS}`,
        [
          user.id,
          input.secretDigest,
          user.securityVersion,
          input.now,
          input.now,
          input.idleExpiresAt,
          input.absoluteExpiresAt,
          input.deviceLabel,
        ]
      );

      if (input.contextDigest !== null) {
        const consumed = await client.query(
          `DELETE FROM pre_auth_contexts WHERE secret_digest = $1`,
          [input.contextDigest]
        );
        if (!consumed.rowCount) {
          await client.query('ROLLBACK');
          return { outcome: 'context_changed' };
        }
      }

      await client.query('COMMIT');
      return { outcome: 'signed_in', user, session: asUserSession(session.rows[0]) };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  /**
   * Add the first password to a Google-only account. The user row is the
   * serialization point: a concurrent add loses with `password_already_set`,
   * while a session revoked or version-bumped while waiting loses with
   * `session_changed`.
   */
  async addPassword(input: AddPasswordInput): Promise<AddPasswordOutcome> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      const locked = await client.query(
        `SELECT ${USER_COLUMNS} FROM users WHERE id = $1 FOR UPDATE`,
        [input.userId]
      );
      if (!locked.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'session_changed' };
      }
      const user = asUser(locked.rows[0]);
      if (user.securityVersion !== input.securityVersion) {
        await client.query('ROLLBACK');
        return { outcome: 'session_changed' };
      }

      const session = await client.query(
        `SELECT 1 FROM user_sessions
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
           AND idle_expires_at > $3 AND absolute_expires_at > $3
           AND security_version = $4
         FOR UPDATE`,
        [input.sessionId, input.userId, input.now, input.securityVersion]
      );
      if (!session.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'session_changed' };
      }
      if (user.passwordHash !== null) {
        await client.query('ROLLBACK');
        return { outcome: 'password_already_set' };
      }

      await client.query(
        `UPDATE users SET password_hash = $2, updated_at = $3 WHERE id = $1`,
        [input.userId, input.passwordHash, input.now]
      );
      await client.query('COMMIT');
      return { outcome: 'added' };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  /**
   * Change the password in one transaction. The observed hash is compared
   * before the version so a concurrent change is a 409, while a revoked or
   * version-bumped session is a 401. All sessions are revoked and a
   * replacement password session is inserted at the new version.
   */
  async changePassword(input: ChangePasswordInput): Promise<ChangePasswordOutcome> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      const locked = await client.query(
        `SELECT ${USER_COLUMNS} FROM users WHERE id = $1 FOR UPDATE`,
        [input.userId]
      );
      if (!locked.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'session_changed' };
      }
      const user = asUser(locked.rows[0]);
      if (user.passwordHash !== input.observedPasswordHash) {
        await client.query('ROLLBACK');
        return { outcome: 'password_changed' };
      }
      if (user.securityVersion !== input.securityVersion) {
        await client.query('ROLLBACK');
        return { outcome: 'session_changed' };
      }

      const session = await client.query(
        `SELECT 1 FROM user_sessions
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
           AND idle_expires_at > $3 AND absolute_expires_at > $3
           AND security_version = $4
         FOR UPDATE`,
        [input.sessionId, input.userId, input.now, input.securityVersion]
      );
      if (!session.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'session_changed' };
      }

      const securityVersion = user.securityVersion + 1;
      await client.query(
        `UPDATE users
         SET password_hash = $2, security_version = $3, updated_at = $4
         WHERE id = $1`,
        [input.userId, input.passwordHash, securityVersion, input.now]
      );
      await client.query(
        `UPDATE user_sessions
         SET revoked_at = $2, revocation_reason = 'password_change'
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [input.userId, input.now]
      );
      const replacement = await client.query(
        `INSERT INTO user_sessions
           (user_id, secret_digest, security_version, sign_in_method, created_at,
            last_activity_at, idle_expires_at, absolute_expires_at, device_label)
         VALUES ($1, $2, $3, 'password', $4, $5, $6, $7, $8)
         RETURNING ${SESSION_COLUMNS}`,
        [
          input.userId,
          input.secretDigest,
          securityVersion,
          input.now,
          input.now,
          input.idleExpiresAt,
          input.absoluteExpiresAt,
          input.deviceLabel,
        ]
      );

      await client.query('COMMIT');
      return {
        outcome: 'changed',
        session: asUserSession(replacement.rows[0]),
      };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  async createApiKey(
    userId: string,
    keyId: string,
    keyType: 'live' | 'test',
    keyLast4: string,
    keyHash: string,
    expiresAt: Date | null,
    metadata: ApiKeyMetadata = { label: null, description: null }
  ): Promise<ApiKey> {
    const result = await this.pool.query(
      INSERT_API_KEY,
      [userId, keyId, keyType, keyLast4, keyHash, expiresAt, metadata.label, metadata.description]
    );
    return asApiKey(result.rows[0]);
  }

  async revokeApiKey(keyId: string): Promise<void> {
    await this.pool.query(
      `UPDATE api_keys SET is_active = false, revoked_at = now() WHERE key_id = $1`,
      [keyId]
    );
  }

  /**
   * Revokes one key only when the row belongs to the user. A missing or
   * foreign id is the same result, so callers cannot learn that it exists.
   */
  async revokeOwnedApiKey(userId: string, id: string): Promise<'revoked' | 'not_found'> {
    if (!isUuid(id)) return 'not_found';
    const result = await this.pool.query(
      `UPDATE api_keys
       SET is_active = false, revoked_at = now()
       WHERE id = $1 AND user_id = $2
       RETURNING id`,
      [id, userId]
    );
    if ((result.rowCount ?? 0) === 0) return 'not_found';
    return 'revoked';
  }

  /**
   * Updates only the supplied metadata fields on an owned key. Missing or
   * foreign ids return the same `not_found` result without revealing existence.
   */
  async updateOwnedApiKeyMetadata(
    userId: string,
    id: string,
    patch: ApiKeyMetadataPatch
  ): Promise<UpdateOwnedApiKeyMetadataResult> {
    if (!isUuid(id)) {
      return { outcome: 'not_found' };
    }

    const assignments: string[] = [];
    const params: unknown[] = [id, userId];
    if (Object.hasOwn(patch, 'label') && patch.label !== undefined) {
      params.push(patch.label);
      assignments.push(`label = $${params.length}`);
    }
    if (Object.hasOwn(patch, 'description') && patch.description !== undefined) {
      params.push(patch.description);
      assignments.push(`description = $${params.length}`);
    }
    if (assignments.length === 0) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'At least one of label or description is required', [
        { path: '' },
      ]);
    }

    const started = Date.now();
    try {
      const result = await this.pool.query(
        `UPDATE api_keys
         SET ${assignments.join(', ')}
         WHERE id = $1 AND user_id = $2
         RETURNING id, user_id, key_id, key_type, key_last4, key_hash, is_active, revoked_at, expires_at, created_at, label, description, allowed_ips, allowed_origins, restriction_mode`,
        params
      );
      const row = result.rows[0];
      if (row === undefined) {
        return { outcome: 'not_found' };
      }
      return { outcome: 'updated', key: asApiKey(row) };
    } catch (error) {
      return this.fail(started, true, error);
    }
  }

  /**
   * Replaces an owned key in one transaction. The old row stays active if
   * issuing or inserting the replacement fails.
   */
  async rotateOwnedApiKey(
    userId: string,
    id: string,
    { now, expiresAt }: RotateOwnedApiKeyOptions,
    issue: (keyType: 'live' | 'test') => IssuedApiKeyMaterial
  ): Promise<RotateOwnedApiKeyResult> {
    if (!isUuid(id)) return { outcome: 'not_found' };

    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      const locked = await client.query<{
        key_type: string;
        expiry_to_inherit: string | null;
        is_expired: boolean | null;
        label: string | null;
        description: string | null;
      }>(
        `SELECT key_type, expires_at::text AS expiry_to_inherit, expires_at <= $3 AS is_expired,
                label, description
         FROM api_keys
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
         FOR UPDATE`,
        [id, userId, now]
      );
      const row = locked.rows[0];
      if (row === undefined) {
        await client.query('ROLLBACK');
        return { outcome: 'not_found' };
      }
      if (expiresAt === undefined && row.is_expired) {
        await client.query('ROLLBACK');
        return { outcome: 'expiry_required' };
      }
      if (row.key_type !== 'live' && row.key_type !== 'test') {
        throw new HttpError(500, 'INTERNAL_ERROR', 'Unexpected error');
      }

      // Carry inherited database timestamps through with their original precision.
      const replacementExpiry = expiresAt === undefined ? row.expiry_to_inherit : expiresAt;
      const issued = issue(row.key_type);
      await client.query(
        `UPDATE api_keys SET is_active = false, revoked_at = now() WHERE id = $1`,
        [id]
      );
      const inserted = await client.query(INSERT_API_KEY, [
        userId,
        issued.keyId,
        row.key_type,
        issued.keyLast4,
        issued.keyHash,
        replacementExpiry,
        row.label,
        row.description,
      ]);

      await client.query('COMMIT');
      return { outcome: 'rotated', key: asApiKey(inserted.rows[0]) };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  async createCreditTransaction(
    userId: string,
    amount: number,
    reason: CreditTransactionReason,
    referenceId: string | null,
    amountCents: number | null = null
  ): Promise<CreditTransaction> {
    assertValidAmountCents(amountCents);
    const result = await this.pool.query(
      `INSERT INTO credit_transactions (user_id, amount, reason, reference_id, amount_cents)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, user_id, amount, amount_cents, reason, reference_id, api_key_id, created_at`,
      [userId, amount, reason, referenceId, amountCents]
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
    referenceId: string | null,
    amountCents: number | null = null
  ): Promise<CreditMutationResult> {
    assertValidAmountCents(amountCents);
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
          `SELECT id, amount, amount_cents FROM credit_transactions
           WHERE user_id = $1 AND reason = $2 AND reference_id = $3 LIMIT 1`,
          [userId, reason, referenceId]
        );
        const existing = duplicate.rows[0];
        if (existing) {
          const existingAmount = Number(existing.amount);
          const rawExistingCents = existing.amount_cents;
          const existingAmountCents =
            rawExistingCents === null || rawExistingCents === undefined
              ? null
              : Number(rawExistingCents);
          if (existingAmount !== amount || existingAmountCents !== amountCents) {
            throw new HttpError(
              409,
              'PAYMENT_REFERENCE_CONFLICT',
              'Reference was already used for a different purchase'
            );
          }
          throw new HttpError(409, 'DUPLICATE_TRANSACTION', 'This transaction was already applied');
        }
      }

      const transaction = await client.query(
        `INSERT INTO credit_transactions (user_id, amount, reason, reference_id, amount_cents)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, user_id, amount, amount_cents, reason, reference_id, api_key_id, created_at`,
        [userId, amount, reason, referenceId, amountCents]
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
    referenceId: string,
    apiKeyId: string | null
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
        `INSERT INTO credit_transactions (user_id, amount, reason, reference_id, api_key_id)
         VALUES ($1, $2, 'api_call', $3, $4)`,
        [userId, -amount, referenceId, apiKeyId]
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

      assertValidAmountCents(request.amountCents);
      await client.query(
        `INSERT INTO credit_transactions (user_id, amount, reason, reference_id, amount_cents)
         VALUES ($1, $2, 'x402_topup', $3, $4)`,
        [request.userId, request.credits, `mock:${request.referenceId}`, request.amountCents]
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

  async createSession(input: NewSession): Promise<UserSession> {
    const started = Date.now();
    try {
      const result = await this.pool.query(
        `INSERT INTO user_sessions
           (user_id, secret_digest, security_version, sign_in_method, created_at,
            last_activity_at, idle_expires_at, absolute_expires_at, device_label)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING ${SESSION_COLUMNS}`,
        [
          input.userId,
          input.secretDigest,
          input.securityVersion,
          input.signInMethod,
          input.createdAt,
          input.lastActivityAt,
          input.idleExpiresAt,
          input.absoluteExpiresAt,
          input.deviceLabel,
        ]
      );
      return asUserSession(result.rows[0]);
    } catch (error) {
      return this.fail(started, true, error);
    }
  }

  async resolveSession(secretDigest: string, now: Date): Promise<ResolvedSession | null> {
    const started = Date.now();
    try {
      const result = await this.pool.query(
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
    } catch (error) {
      return this.fail(started, true, error);
    }
  }

  async renewSession(id: string, now: Date, idleExpiresAt: Date): Promise<UserSession | null> {
    const started = Date.now();
    try {
      const result = await this.pool.query(
        `UPDATE user_sessions s
         SET last_activity_at = $2, idle_expires_at = $3
         WHERE s.id = $1
           AND s.revoked_at IS NULL
           AND s.idle_expires_at > $2
           AND s.absolute_expires_at > $2
           AND s.security_version = (SELECT security_version FROM users WHERE id = s.user_id)
         RETURNING ${SESSION_COLUMNS}`,
        [id, now, idleExpiresAt]
      );
      return result.rows[0] ? asUserSession(result.rows[0]) : null;
    } catch (error) {
      return this.fail(started, true, error);
    }
  }

  async revokeSession(
    id: string,
    userId: string,
    reason: SessionRevocationReason,
    now: Date
  ): Promise<SessionRevokeResult> {
    const started = Date.now();
    try {
      const updated = await this.pool.query(
        `UPDATE user_sessions
         SET revoked_at = $3, revocation_reason = $4
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
         RETURNING id`,
        [id, userId, now, reason]
      );
      if (updated.rowCount) return 'revoked';

      const existing = await this.pool.query(
        `SELECT 1 FROM user_sessions WHERE id = $1 AND user_id = $2`,
        [id, userId]
      );
      return existing.rowCount ? 'already_revoked' : 'not_found';
    } catch (error) {
      return this.fail(started, true, error);
    }
  }

  async revokeAllSessions(
    userId: string,
    reason: SessionRevocationReason,
    now: Date
  ): Promise<void> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');
      await client.query(
        `UPDATE users SET security_version = security_version + 1, updated_at = $2 WHERE id = $1`,
        [userId, now]
      );
      await client.query(
        `UPDATE user_sessions
         SET revoked_at = $2, revocation_reason = $3
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId, now, reason]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  async listLiveSessions(userId: string, now: Date): Promise<UserSession[]> {
    const started = Date.now();
    try {
      const result = await this.pool.query(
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
    } catch (error) {
      return this.fail(started, true, error);
    }
  }

  async createPreAuthContext(secretDigest: string, expiresAt: Date): Promise<void> {
    const started = Date.now();
    try {
      await this.pool.query(
        `INSERT INTO pre_auth_contexts (secret_digest, expires_at)
         VALUES ($1, $2)`,
        [secretDigest, expiresAt]
      );
    } catch (error) {
      this.fail(started, true, error);
    }
  }

  async findPreAuthContext(secretDigest: string, now: Date): Promise<PreAuthContext | null> {
    const started = Date.now();
    try {
      const result = await this.pool.query<{ secret_digest: string; expires_at: string }>(
        `SELECT secret_digest, expires_at
         FROM pre_auth_contexts
         WHERE secret_digest = $1 AND expires_at > $2`,
        [secretDigest, now]
      );
      const row = result.rows[0];
      return row ? { secretDigest: row.secret_digest, expiresAt: new Date(row.expires_at) } : null;
    } catch (error) {
      return this.fail(started, true, error);
    }
  }

  async consumePreAuthContext(secretDigest: string, now: Date): Promise<boolean> {
    const started = Date.now();
    try {
      const result = await this.pool.query(
        `DELETE FROM pre_auth_contexts
         WHERE secret_digest = $1 AND expires_at > $2
         RETURNING secret_digest`,
        [secretDigest, now]
      );
      return (result.rowCount ?? 0) > 0;
    } catch (error) {
      return this.fail(started, true, error);
    }
  }

  /** Expiry-agnostic read, used to tell an expired context from a consumed one. */
  async findPreAuthContextRecord(secretDigest: string): Promise<PreAuthContext | null> {
    const started = Date.now();
    try {
      const result = await this.pool.query<{ secret_digest: string; expires_at: string }>(
        `SELECT secret_digest, expires_at
         FROM pre_auth_contexts
         WHERE secret_digest = $1`,
        [secretDigest]
      );
      const row = result.rows[0];
      return row ? { secretDigest: row.secret_digest, expiresAt: new Date(row.expires_at) } : null;
    } catch (error) {
      return this.fail(started, true, error);
    }
  }

  async hasGoogleIdentity(userId: string): Promise<boolean> {
    const started = Date.now();
    try {
      const result = await this.pool.query(
        `SELECT 1 FROM google_identities WHERE user_id = $1 LIMIT 1`,
        [userId]
      );
      return (result.rowCount ?? 0) > 0;
    } catch (error) {
      return this.fail(started, true, error);
    }
  }

  async createGoogleAttempt(
    input: CreateGoogleAttemptInput
  ): Promise<CreateGoogleAttemptOutcome> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      if (input.binding.kind === 'sign_in') {
        const context = await client.query<{ expires_at: string }>(
          `SELECT expires_at FROM pre_auth_contexts
           WHERE secret_digest = $1 AND expires_at > $2
           FOR UPDATE`,
          [input.binding.contextDigest, input.now]
        );
        if (!context.rowCount) {
          await client.query('ROLLBACK');
          return { outcome: 'context_invalid' };
        }
        const bindingExpiry = new Date(context.rows[0]!.expires_at).getTime();
        const attemptExpiry = new Date(Math.min(input.expiresAt.getTime(), bindingExpiry));

        const count = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM google_attempts
           WHERE context_digest = $1 AND expires_at > $2`,
          [input.binding.contextDigest, input.now]
        );
        if (Number(count.rows[0]?.count ?? 0) >= 3) {
          await client.query('ROLLBACK');
          return { outcome: 'limit_exceeded' };
        }

        await client.query(
          `INSERT INTO google_attempts
             (state_digest, context_digest, nonce, encrypted_verifier, expires_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            input.stateDigest,
            input.binding.contextDigest,
            input.nonce,
            input.encryptedVerifier,
            attemptExpiry,
          ]
        );
        await client.query('COMMIT');
        return { outcome: 'created', expiresAt: attemptExpiry };
      }

      const userRes = await client.query<{
        security_version: number;
        google_link_revision: number;
      }>(
        `SELECT security_version, google_link_revision FROM users WHERE id = $1 FOR UPDATE`,
        [input.binding.userId]
      );
      if (!userRes.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }
      if (Number(userRes.rows[0]!.security_version) !== input.binding.securityVersion) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }

      const sessionRes = await client.query<{
        idle_expires_at: string;
        absolute_expires_at: string;
      }>(
        `SELECT idle_expires_at, absolute_expires_at FROM user_sessions
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
           AND idle_expires_at > $3 AND absolute_expires_at > $3
           AND security_version = $4
         FOR UPDATE`,
        [
          input.binding.sessionId,
          input.binding.userId,
          input.now,
          input.binding.securityVersion,
        ]
      );
      if (!sessionRes.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }
      if (Number(userRes.rows[0]!.google_link_revision) !== input.binding.linkRevision) {
        await client.query('ROLLBACK');
        return { outcome: 'revision_changed' };
      }

      const idleExpiry = new Date(sessionRes.rows[0]!.idle_expires_at).getTime();
      const absoluteExpiry = new Date(sessionRes.rows[0]!.absolute_expires_at).getTime();
      const attemptExpiry = new Date(
        Math.min(input.expiresAt.getTime(), idleExpiry, absoluteExpiry)
      );

      const count = await client.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM google_attempts
         WHERE session_id = $1 AND expires_at > $2`,
        [input.binding.sessionId, input.now]
      );
      if (Number(count.rows[0]?.count ?? 0) >= 3) {
        await client.query('ROLLBACK');
        return { outcome: 'limit_exceeded' };
      }

      await client.query(
        `INSERT INTO google_attempts
           (state_digest, session_id, link_revision, nonce, encrypted_verifier, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          input.stateDigest,
          input.binding.sessionId,
          input.binding.linkRevision,
          input.nonce,
          input.encryptedVerifier,
          attemptExpiry,
        ]
      );
      await client.query('COMMIT');
      return { outcome: 'created', expiresAt: attemptExpiry };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  async claimGoogleAttempt(
    input: ClaimGoogleAttemptInput
  ): Promise<ClaimGoogleAttemptOutcome> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      if (input.binding.kind === 'sign_in') {
        const context = await client.query<{ expires_at: string }>(
          `SELECT expires_at FROM pre_auth_contexts
           WHERE secret_digest = $1 AND expires_at > $2
           FOR UPDATE`,
          [input.binding.contextDigest, input.now]
        );
        if (!context.rowCount) {
          await client.query('ROLLBACK');
          return { outcome: 'invalid' };
        }

        const attempt = await client.query<{
          nonce: string | null;
          encrypted_verifier: string | null;
          expires_at: string;
        }>(
          `SELECT nonce, encrypted_verifier, expires_at
           FROM google_attempts
           WHERE state_digest = $1 AND context_digest = $2 AND expires_at > $3
           FOR UPDATE`,
          [input.stateDigest, input.binding.contextDigest, input.now]
        );
        const row = attempt.rows[0];
        if (!row || row.nonce === null || row.encrypted_verifier === null) {
          await client.query('ROLLBACK');
          return { outcome: 'invalid' };
        }

        await client.query(
          `UPDATE google_attempts
           SET nonce = NULL, encrypted_verifier = NULL
           WHERE state_digest = $1`,
          [input.stateDigest]
        );
        await client.query('COMMIT');
        return {
          outcome: 'claimed',
          nonce: row.nonce,
          encryptedVerifier: row.encrypted_verifier,
          linkRevision: null,
          expiresAt: new Date(row.expires_at),
        };
      }

      const userRes = await client.query<{
        security_version: number;
        google_link_revision: number;
      }>(
        `SELECT security_version, google_link_revision FROM users WHERE id = $1 FOR UPDATE`,
        [input.binding.userId]
      );
      if (!userRes.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }
      const userSecurityVersion = Number(userRes.rows[0]!.security_version);
      const userLinkRevision = Number(userRes.rows[0]!.google_link_revision);

      const sessionRes = await client.query(
        `SELECT 1 FROM user_sessions
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
           AND idle_expires_at > $3 AND absolute_expires_at > $3
           AND security_version = $4
         FOR UPDATE`,
        [input.binding.sessionId, input.binding.userId, input.now, userSecurityVersion]
      );
      if (!sessionRes.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }

      const attempt = await client.query<{
        link_revision: number | null;
        nonce: string | null;
        encrypted_verifier: string | null;
        expires_at: string;
      }>(
        `SELECT link_revision, nonce, encrypted_verifier, expires_at
         FROM google_attempts
         WHERE state_digest = $1 AND session_id = $2 AND expires_at > $3
         FOR UPDATE`,
        [input.stateDigest, input.binding.sessionId, input.now]
      );
      const row = attempt.rows[0];
      if (
        !row ||
        row.nonce === null ||
        row.encrypted_verifier === null ||
        row.link_revision === null
      ) {
        await client.query('ROLLBACK');
        return { outcome: 'invalid' };
      }
      if (Number(row.link_revision) !== userLinkRevision) {
        await client.query('ROLLBACK');
        return { outcome: 'revision_changed' };
      }

      await client.query(
        `UPDATE google_attempts
         SET nonce = NULL, encrypted_verifier = NULL
         WHERE state_digest = $1`,
        [input.stateDigest]
      );
      await client.query('COMMIT');
      return {
        outcome: 'claimed',
        nonce: row.nonce,
        encryptedVerifier: row.encrypted_verifier,
        linkRevision: Number(row.link_revision),
        expiresAt: new Date(row.expires_at),
      };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  async publishGoogleCompletion(
    input: PublishGoogleCompletionInput
  ): Promise<PublishGoogleCompletionOutcome> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      const locked = await client.query<{ expires_at: string }>(
        `SELECT expires_at FROM google_attempts
         WHERE state_digest = $1
           AND expires_at > $2
           AND nonce IS NULL
           AND encrypted_verifier IS NULL
           AND completion_digest IS NULL
         FOR UPDATE`,
        [input.stateDigest, input.now]
      );
      if (!locked.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'invalid' };
      }

      let observedLink: GoogleCompletionProof['observedLink'] = null;
      if (input.observeLink) {
        const linked = await client.query<{
          user_id: string;
          google_link_revision: number;
        }>(
          `SELECT g.user_id, u.google_link_revision
           FROM google_identities g
           JOIN users u ON u.id = g.user_id
           WHERE g.issuer = $1 AND g.subject = $2`,
          [input.identity.issuer, input.identity.subject]
        );
        if (linked.rowCount) {
          observedLink = {
            userId: linked.rows[0]!.user_id,
            revision: Number(linked.rows[0]!.google_link_revision),
          };
        }
      }

      const proof: GoogleCompletionProof = {
        identity: input.identity,
        observedLink,
      };
      const updated = await client.query<{ expires_at: string }>(
        `UPDATE google_attempts
         SET completion_digest = $2,
             completion_proof = $3::jsonb,
             expires_at = LEAST(expires_at, $4)
         WHERE state_digest = $1
         RETURNING expires_at`,
        [
          input.stateDigest,
          input.completionDigest,
          JSON.stringify(proof),
          input.completionExpiresAt,
        ]
      );
      await client.query('COMMIT');
      return {
        outcome: 'published',
        expiresAt: new Date(updated.rows[0]!.expires_at),
      };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  async consumeGoogleCompletion(
    input: ConsumeGoogleCompletionInput
  ): Promise<ConsumeGoogleCompletionOutcome> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      if (input.binding.kind === 'sign_in') {
        const context = await client.query(
          `SELECT 1 FROM pre_auth_contexts
           WHERE secret_digest = $1 AND expires_at > $2
           FOR UPDATE`,
          [input.binding.contextDigest, input.now]
        );
        if (!context.rowCount) {
          await client.query('ROLLBACK');
          return { outcome: 'invalid' };
        }

        const deleted = await client.query<{ completion_proof: GoogleCompletionProof }>(
          `DELETE FROM google_attempts
           WHERE completion_digest = $1 AND context_digest = $2 AND expires_at > $3
           RETURNING completion_proof`,
          [input.completionDigest, input.binding.contextDigest, input.now]
        );
        if (!deleted.rowCount) {
          await client.query('ROLLBACK');
          return { outcome: 'invalid' };
        }
        await client.query('COMMIT');
        return { outcome: 'consumed', proof: deleted.rows[0]!.completion_proof };
      }

      const userRes = await client.query<{
        security_version: number;
        google_link_revision: number;
      }>(
        `SELECT security_version, google_link_revision FROM users WHERE id = $1 FOR UPDATE`,
        [input.binding.userId]
      );
      if (
        !userRes.rowCount ||
        Number(userRes.rows[0]!.security_version) !== input.binding.securityVersion
      ) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }

      const sessionRes = await client.query(
        `SELECT 1 FROM user_sessions
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
           AND idle_expires_at > $3 AND absolute_expires_at > $3
           AND security_version = $4
         FOR UPDATE`,
        [
          input.binding.sessionId,
          input.binding.userId,
          input.now,
          input.binding.securityVersion,
        ]
      );
      if (!sessionRes.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }

      const attempt = await client.query<{
        state_digest: string;
        link_revision: number | null;
        completion_proof: GoogleCompletionProof;
      }>(
        `SELECT state_digest, link_revision, completion_proof
         FROM google_attempts
         WHERE completion_digest = $1 AND session_id = $2 AND expires_at > $3
         FOR UPDATE`,
        [input.completionDigest, input.binding.sessionId, input.now]
      );
      if (!attempt.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'invalid' };
      }
      const row = attempt.rows[0]!;
      if (
        Number(row.link_revision) !== input.binding.linkRevision ||
        Number(userRes.rows[0]!.google_link_revision) !== input.binding.linkRevision
      ) {
        await client.query('ROLLBACK');
        return { outcome: 'revision_changed' };
      }

      await client.query(`DELETE FROM google_attempts WHERE state_digest = $1`, [
        row.state_digest,
      ]);
      await client.query('COMMIT');
      return { outcome: 'consumed', proof: row.completion_proof };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  async deleteGoogleAttempt(stateDigest: string): Promise<void> {
    const started = Date.now();
    try {
      await this.pool.query(`DELETE FROM google_attempts WHERE state_digest = $1`, [
        stateDigest,
      ]);
    } catch (error) {
      this.fail(started, true, error);
    }
  }

  /**
   * Consume a sign_in Google completion and apply the account decision inside
   * a savepoint. Expected 4xx decisions roll back only the savepoint and commit
   * the deletion of the completion attempt so it cannot be replayed; unexpected
   * failures roll back the entire transaction.
   */
  async completeGoogleSignIn(
    input: CompleteGoogleSignInInput
  ): Promise<CompleteGoogleSignInOutcome> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      const context = await client.query<{ expires_at: string }>(
        `SELECT expires_at FROM pre_auth_contexts WHERE secret_digest = $1 FOR UPDATE`,
        [input.contextDigest]
      );
      if (!context.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'flow_invalid' };
      }
      if (new Date(context.rows[0]!.expires_at) <= input.now) {
        await client.query('ROLLBACK');
        return { outcome: 'context_expired' };
      }

      const deleted = await client.query<{ completion_proof: GoogleCompletionProof }>(
        `DELETE FROM google_attempts
         WHERE completion_digest = $1 AND context_digest = $2 AND expires_at > $3
         RETURNING completion_proof`,
        [input.completionDigest, input.contextDigest, input.now]
      );
      if (!deleted.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'flow_invalid' };
      }

      const proof = deleted.rows[0]!.completion_proof;
      await client.query('SAVEPOINT google_complete_account');

      let user: User;
      let outcome: 'signed_in' | 'signed_up';

      if (proof.observedLink !== null) {
        const userRes = await client.query(
          `SELECT ${USER_COLUMNS} FROM users WHERE id = $1 FOR UPDATE`,
          [proof.observedLink.userId]
        );
        const identityRes = await client.query(
          `SELECT 1 FROM google_identities
           WHERE user_id = $1 AND issuer = $2 AND subject = $3`,
          [proof.observedLink.userId, proof.identity.issuer, proof.identity.subject]
        );
        const existing = userRes.rowCount ? asUser(userRes.rows[0]!) : null;
        if (
          existing === null ||
          existing.googleLinkRevision !== proof.observedLink.revision ||
          !identityRes.rowCount
        ) {
          await client.query('ROLLBACK TO SAVEPOINT google_complete_account');
          await client.query('RELEASE SAVEPOINT google_complete_account');
          await client.query('COMMIT');
          return { outcome: 'flow_invalid' };
        }
        await client.query('RELEASE SAVEPOINT google_complete_account');
        user = existing;
        outcome = 'signed_in';
      } else {
        const subjectLinked = await client.query(
          `SELECT 1 FROM google_identities WHERE issuer = $1 AND subject = $2`,
          [proof.identity.issuer, proof.identity.subject]
        );
        if (subjectLinked.rowCount) {
          await client.query('ROLLBACK TO SAVEPOINT google_complete_account');
          await client.query('RELEASE SAVEPOINT google_complete_account');
          await client.query('COMMIT');
          return { outcome: 'flow_invalid' };
        }

        const normalizedEmail = proof.identity.emailVerified
          ? tryParseEmail(proof.identity.email)
          : null;
        if (normalizedEmail === null) {
          await client.query('ROLLBACK TO SAVEPOINT google_complete_account');
          await client.query('RELEASE SAVEPOINT google_complete_account');
          await client.query('COMMIT');
          return { outcome: 'email_required' };
        }

        const insertedUser = await client.query(
          `INSERT INTO users (email, password_hash, google_link_revision, full_name, avatar_url)
           VALUES ($1, NULL, 1, $2, $3)
           ON CONFLICT (email) DO NOTHING
           RETURNING ${USER_COLUMNS}`,
          [
            normalizedEmail,
            proof.identity.name ?? null,
            proof.identity.picture ?? null,
          ]
        );
        if (!insertedUser.rowCount) {
          const racedSubject = await client.query(
            `SELECT 1 FROM google_identities WHERE issuer = $1 AND subject = $2`,
            [proof.identity.issuer, proof.identity.subject]
          );
          await client.query('ROLLBACK TO SAVEPOINT google_complete_account');
          await client.query('RELEASE SAVEPOINT google_complete_account');
          await client.query('COMMIT');
          return racedSubject.rowCount
            ? { outcome: 'flow_invalid' }
            : { outcome: 'email_in_use' };
        }

        user = asUser(insertedUser.rows[0]!);
        const insertedIdentity = await client.query(
          `INSERT INTO google_identities (user_id, issuer, subject)
           VALUES ($1, $2, $3)
           ON CONFLICT DO NOTHING
           RETURNING user_id`,
          [user.id, proof.identity.issuer, proof.identity.subject]
        );
        if (!insertedIdentity.rowCount) {
          await client.query('ROLLBACK TO SAVEPOINT google_complete_account');
          await client.query('RELEASE SAVEPOINT google_complete_account');
          await client.query('COMMIT');
          return { outcome: 'flow_invalid' };
        }
        await client.query('RELEASE SAVEPOINT google_complete_account');
        outcome = 'signed_up';
      }

      const sessionRes = await client.query(
        `INSERT INTO user_sessions
           (user_id, secret_digest, security_version, sign_in_method, created_at,
            last_activity_at, idle_expires_at, absolute_expires_at, device_label)
         VALUES ($1, $2, $3, 'google', $4, $5, $6, $7, $8)
         RETURNING ${SESSION_COLUMNS}`,
        [
          user.id,
          input.secretDigest,
          user.securityVersion,
          input.now,
          input.now,
          input.idleExpiresAt,
          input.absoluteExpiresAt,
          input.deviceLabel,
        ]
      );
      const consumedContext = await client.query(
        `DELETE FROM pre_auth_contexts WHERE secret_digest = $1`,
        [input.contextDigest]
      );
      if (!consumedContext.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'flow_invalid' };
      }

      await client.query('COMMIT');
      return {
        outcome,
        user,
        session: asUserSession(sessionRes.rows[0]!),
      };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  /**
   * Consume a link-bound Google completion and attach the identity to the live
   * user inside one transaction. Idempotent when the same identity is already
   * linked; increments `google_link_revision` only when a new link is inserted.
   */
  async completeGoogleLink(
    input: CompleteGoogleLinkInput
  ): Promise<CompleteGoogleLinkOutcome> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      const userRes = await client.query<{
        security_version: number;
        google_link_revision: number;
      }>(
        `SELECT security_version, google_link_revision FROM users WHERE id = $1 FOR UPDATE`,
        [input.userId]
      );
      if (
        !userRes.rowCount ||
        Number(userRes.rows[0]!.security_version) !== input.securityVersion
      ) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }

      const sessionRes = await client.query(
        `SELECT 1 FROM user_sessions
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
           AND idle_expires_at > $3 AND absolute_expires_at > $3
           AND security_version = $4
         FOR UPDATE`,
        [input.sessionId, input.userId, input.now, input.securityVersion]
      );
      if (!sessionRes.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }

      const deleted = await client.query<{
        link_revision: number | null;
        completion_proof: GoogleCompletionProof;
      }>(
        `DELETE FROM google_attempts
         WHERE completion_digest = $1 AND session_id = $2 AND expires_at > $3
         RETURNING link_revision, completion_proof`,
        [input.completionDigest, input.sessionId, input.now]
      );
      if (!deleted.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'flow_invalid' };
      }

      const row = deleted.rows[0]!;
      const userRevision = Number(userRes.rows[0]!.google_link_revision);
      if (row.link_revision === null || Number(row.link_revision) !== userRevision) {
        await client.query('COMMIT');
        return { outcome: 'flow_invalid' };
      }

      const proof = row.completion_proof;
      const existingForUser = await client.query<{ issuer: string; subject: string }>(
        `SELECT issuer, subject FROM google_identities WHERE user_id = $1`,
        [input.userId]
      );
      const current = existingForUser.rows[0];
      if (current !== undefined) {
        await client.query('COMMIT');
        const sameIdentity =
          current.issuer === proof.identity.issuer && current.subject === proof.identity.subject;
        return sameIdentity ? { outcome: 'linked' } : { outcome: 'link_conflict' };
      }

      const inserted = await client.query(
        `INSERT INTO google_identities (user_id, issuer, subject)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING
         RETURNING user_id`,
        [input.userId, proof.identity.issuer, proof.identity.subject]
      );
      if (!inserted.rowCount) {
        await client.query('COMMIT');
        return { outcome: 'link_conflict' };
      }

      await client.query(
        `UPDATE users
         SET google_link_revision = google_link_revision + 1, updated_at = $2
         WHERE id = $1`,
        [input.userId, input.now]
      );
      await client.query('COMMIT');
      return { outcome: 'linked' };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  /**
   * Unlink Google from an account that already has a password. Increments
   * `google_link_revision` if an identity row was deleted and revokes all
   * other Google-origin sessions while keeping the current session and all
   * password sessions alive.
   */
  async unlinkGoogle(input: UnlinkGoogleInput): Promise<UnlinkGoogleOutcome> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      const userRes = await client.query<{
        password_hash: string | null;
        security_version: number;
      }>(
        `SELECT password_hash, security_version FROM users WHERE id = $1 FOR UPDATE`,
        [input.userId]
      );
      if (
        !userRes.rowCount ||
        Number(userRes.rows[0]!.security_version) !== input.securityVersion
      ) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }

      const sessionRes = await client.query(
        `SELECT 1 FROM user_sessions
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
           AND idle_expires_at > $3 AND absolute_expires_at > $3
           AND security_version = $4
         FOR UPDATE`,
        [input.sessionId, input.userId, input.now, input.securityVersion]
      );
      if (!sessionRes.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }

      if (userRes.rows[0]!.password_hash === null) {
        await client.query('ROLLBACK');
        return { outcome: 'password_required' };
      }

      const deleted = await client.query(
        `DELETE FROM google_identities WHERE user_id = $1 RETURNING user_id`,
        [input.userId]
      );
      if (deleted.rowCount) {
        await client.query(
          `UPDATE users
           SET google_link_revision = google_link_revision + 1, updated_at = $2
           WHERE id = $1`,
          [input.userId, input.now]
        );
      }

      await client.query(
        `UPDATE user_sessions
         SET revoked_at = $2, revocation_reason = 'google_unlink'
         WHERE user_id = $1
           AND id <> $3
           AND sign_in_method = 'google'
           AND revoked_at IS NULL`,
        [input.userId, input.now, input.sessionId]
      );

      await client.query('COMMIT');
      return { outcome: 'unlinked' };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, client !== undefined, error);
    } finally {
      client?.release();
    }
  }

  async touchApiKeyLastUsed(id: string, now: Date, spacerMs: number): Promise<void> {
    await this.pool.query(
      `UPDATE api_keys
       SET last_used_at = $2
       WHERE id = $1
         AND (last_used_at IS NULL OR last_used_at <= $2::timestamptz - ($3 * interval '1 millisecond'))`,
      [id, now, spacerMs]
    );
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
