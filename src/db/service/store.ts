import { z } from 'zod';

import { GOOGLE_CANONICAL_ISSUER } from '../../auth/google-oidc.ts';
import { tryParseEmail } from '../../auth/validation.ts';
import { HttpError } from '../../http/errors.ts';
import type { Logger } from '../../logger/types.ts';
import {
  attachDatabaseErrorMeta,
  databasePoolCounts,
  describeDatabaseError,
  queryPool,
  readDatabaseErrorMeta,
} from '../pool.ts';
import {
  PgIntSchema,
  PgNullableIntSchema,
  PgTimestampSchema,
  type SqlClient,
  type SqlPool,
} from '../rows.ts';
import {
  API_KEY_CONTEXT_COLUMNS,
  asResolvedApiKeyContext,
} from './api-key-context-row.ts';
import { PgReader } from './reader.ts';
import {
  asApiKey,
  asCreditBalance,
  asCreditTransaction,
  asUser,
  BalanceOnlyRowSchema,
  decodeServiceRow,
  ExpiresAtRowSchema,
  PreAuthContextRowSchema,
} from './row-decoders.ts';
import {
  asResolvedSession,
  asUserSession,
  RESOLVED_SESSION_USER_COLUMNS,
  SESSION_COLUMNS,
  SESSION_COLUMNS_QUALIFIED,
} from './session-row.ts';
import type {
  AddPasswordInput,
  AddPasswordOutcome,
  ApiKey,
  ApiKeyMetadata,
  ApiKeyMetadataPatch,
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
  CreditBalance,
  CreditDeductionResult,
  CreditMutationResult,
  CreditTransaction,
  CreditTransactionReason,
  GoogleCompletionProof,
  IssuedApiKeyMaterial,
  MockPaymentRequest,
  MockPaymentResult,
  NewSession,
  PreAuthContext,
  PublishGoogleCompletionInput,
  PublishGoogleCompletionOutcome,
  ResolvedApiKeyContext,
  ResolvedSession,
  RotateOwnedApiKeyOptions,
  RotateOwnedApiKeyResult,
  ServiceReader,
  ServiceStore,
  SessionRevocationReason,
  SessionRevokeResult,
  SignInOutcome,
  SignInPasswordInput,
  SignupOutcome,
  SignupPasswordInput,
  UnlinkGoogleInput,
  UnlinkGoogleOutcome,
  UpdateOwnedApiKeyMetadataResult,
  User,
  UserSession,
} from './types.ts';

const USER_COLUMNS =
  'id, email, tier_id, password_hash, security_version, google_link_revision, full_name, avatar_url, created_at, updated_at';

const INSERT_API_KEY = `INSERT INTO api_keys (user_id, key_id, key_type, key_last4, key_hash, expires_at, label, description)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  RETURNING id, user_id, key_id, key_type, key_last4, key_hash, is_active, revoked_at, expires_at, created_at, label, description, allowed_ips, allowed_origins, restriction_mode, last_used_at`;

const ExistingCreditTxRowSchema = z.object({
  id: z.string(),
  amount: PgIntSchema,
  amount_cents: PgNullableIntSchema,
});

const SandboxPaymentRowSchema = z.object({
  pack_id: z.string(),
  credits: PgIntSchema,
  status: z.enum(['approved', 'declined', 'failed']),
  previous_balance: PgNullableIntSchema,
  new_balance: PgNullableIntSchema,
});

const RotateKeyLockRowSchema = z.object({
  key_type: z.string(),
  expiry_to_inherit: z.string().nullable(),
  is_expired: z.boolean().nullable(),
  label: z.string().nullable(),
  description: z.string().nullable(),
});

const UserSecurityRowSchema = z.object({
  security_version: PgIntSchema,
  google_link_revision: PgIntSchema,
});

const SessionExpiryRowSchema = z.object({
  idle_expires_at: PgTimestampSchema,
  absolute_expires_at: PgTimestampSchema,
});

const AttemptCountRowSchema = z.object({
  count: PgIntSchema,
});

const ClaimSignInAttemptRowSchema = z.object({
  nonce: z.string().nullable(),
  encrypted_verifier: z.string().nullable(),
  expires_at: PgTimestampSchema,
});

const ClaimLinkAttemptRowSchema = ClaimSignInAttemptRowSchema.extend({
  link_revision: PgNullableIntSchema,
});

const ObservedLinkRowSchema = z.object({
  user_id: z.string(),
  google_link_revision: PgIntSchema,
});

const GoogleIdentitySchema = z.object({
  issuer: z.literal(GOOGLE_CANONICAL_ISSUER),
  subject: z.string(),
  email: z.string().optional(),
  emailVerified: z.boolean(),
  name: z.string().optional(),
  picture: z.string().optional(),
});

const GoogleCompletionProofSchema = z.object({
  identity: GoogleIdentitySchema,
  observedLink: z
    .object({
      userId: z.string(),
      revision: PgIntSchema,
    })
    .nullable(),
});

const CompletionProofRowSchema = z.object({
  completion_proof: GoogleCompletionProofSchema,
});

const ConsumeLinkAttemptRowSchema = z.object({
  state_digest: z.string(),
  link_revision: PgNullableIntSchema,
  completion_proof: GoogleCompletionProofSchema,
});

const CompleteLinkAttemptRowSchema = z.object({
  link_revision: PgNullableIntSchema,
  completion_proof: GoogleCompletionProofSchema,
});

const GoogleIdentityPairRowSchema = z.object({
  issuer: z.string(),
  subject: z.string(),
});

const UnlinkUserRowSchema = z.object({
  password_hash: z.string().nullable(),
  security_version: PgIntSchema,
});

function readBalanceValue(row: unknown, fallback: number): number {
  if (row === undefined) {
    return fallback;
  }
  return decodeServiceRow(BalanceOnlyRowSchema, row).balance;
}

function assertValidAmountCents(amountCents: number | null): void {
  if (amountCents === null) return;
  if (!Number.isSafeInteger(amountCents) || amountCents < 0) {
    throw new HttpError(
      500,
      'INTERNAL_ERROR',
      'Invalid transaction amount in cents',
    );
  }
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export class PgServiceStore implements ServiceStore {
  private readonly pool: SqlPool;
  private readonly logger: Logger;

  constructor(pool: SqlPool, logger: Logger) {
    this.pool = pool;
    this.logger = logger;
  }

  async withSnapshot<T>(fn: (reader: ServiceReader) => Promise<T>): Promise<T> {
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const result = await fn(new PgReader(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  async createUser(email: string, passwordHash: string | null): Promise<User> {
    const result = await queryPool(
      this.pool,
      `INSERT INTO users (email, password_hash) VALUES ($1, $2)
       RETURNING ${USER_COLUMNS}`,
      [email, passwordHash],
    );
    return asUser(result.rows[0]);
  }

  async signupWithPassword(input: SignupPasswordInput): Promise<SignupOutcome> {
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      if (input.contextDigest !== null) {
        const context = await client.query(
          `SELECT 1 FROM pre_auth_contexts
           WHERE secret_digest = $1 AND expires_at > $2
           FOR UPDATE`,
          [input.contextDigest, input.now],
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
        [input.email, input.passwordHash, input.fullName],
      );
      if (!inserted.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'email_conflict' };
      }
      const user = asUser(inserted.rows[0]);

      if (input.contextDigest !== null) {
        const consumed = await client.query(
          `DELETE FROM pre_auth_contexts WHERE secret_digest = $1`,
          [input.contextDigest],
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
        ],
      );

      await client.query('COMMIT');
      return {
        outcome: 'created',
        user,
        session: asUserSession(session.rows[0]),
      };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  async findUserByEmail(email: string): Promise<User | null> {
    const started = performance.now();
    try {
      const result = await queryPool(
        this.pool,
        `SELECT ${USER_COLUMNS} FROM users WHERE email = $1`,
        [email],
      );
      return result.rowCount ? asUser(result.rows[0]) : null;
    } catch (error) {
      return this.fail(started, error, started);
    }
  }

  async signinWithPassword(input: SignInPasswordInput): Promise<SignInOutcome> {
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      if (input.contextDigest !== null) {
        const context = await client.query(
          `SELECT 1 FROM pre_auth_contexts
           WHERE secret_digest = $1 AND expires_at > $2
           FOR UPDATE`,
          [input.contextDigest, input.now],
        );
        if (!context.rowCount) {
          await client.query('ROLLBACK');
          return { outcome: 'context_changed' };
        }
      }

      const locked = await client.query(
        `SELECT ${USER_COLUMNS} FROM users WHERE email = $1 FOR UPDATE`,
        [input.email],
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
        ],
      );

      if (input.contextDigest !== null) {
        const consumed = await client.query(
          `DELETE FROM pre_auth_contexts WHERE secret_digest = $1`,
          [input.contextDigest],
        );
        if (!consumed.rowCount) {
          await client.query('ROLLBACK');
          return { outcome: 'context_changed' };
        }
      }

      await client.query('COMMIT');
      return {
        outcome: 'signed_in',
        user,
        session: asUserSession(session.rows[0]),
      };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  async addPassword(input: AddPasswordInput): Promise<AddPasswordOutcome> {
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      const locked = await client.query(
        `SELECT ${USER_COLUMNS} FROM users WHERE id = $1 FOR UPDATE`,
        [input.userId],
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
        [input.sessionId, input.userId, input.now, input.securityVersion],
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
        [input.userId, input.passwordHash, input.now],
      );
      await client.query('COMMIT');
      return { outcome: 'added' };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  async changePassword(
    input: ChangePasswordInput,
  ): Promise<ChangePasswordOutcome> {
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      const locked = await client.query(
        `SELECT ${USER_COLUMNS} FROM users WHERE id = $1 FOR UPDATE`,
        [input.userId],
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
        [input.sessionId, input.userId, input.now, input.securityVersion],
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
        [input.userId, input.passwordHash, securityVersion, input.now],
      );
      await client.query(
        `UPDATE user_sessions
         SET revoked_at = $2, revocation_reason = 'password_change'
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [input.userId, input.now],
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
        ],
      );

      await client.query('COMMIT');
      return {
        outcome: 'changed',
        session: asUserSession(replacement.rows[0]),
      };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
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
    metadata: ApiKeyMetadata = { label: null, description: null },
  ): Promise<ApiKey> {
    const result = await queryPool(this.pool, INSERT_API_KEY, [
      userId,
      keyId,
      keyType,
      keyLast4,
      keyHash,
      expiresAt,
      metadata.label,
      metadata.description,
    ]);
    return asApiKey(result.rows[0]);
  }

  async revokeApiKey(keyId: string): Promise<void> {
    await queryPool(
      this.pool,
      `UPDATE api_keys SET is_active = false, revoked_at = now() WHERE key_id = $1`,
      [keyId],
    );
  }

  async revokeOwnedApiKey(
    userId: string,
    id: string,
  ): Promise<'revoked' | 'not_found'> {
    if (!isUuid(id)) return 'not_found';
    const result = await queryPool(
      this.pool,
      `UPDATE api_keys
       SET is_active = false, revoked_at = now()
       WHERE id = $1 AND user_id = $2
       RETURNING id`,
      [id, userId],
    );
    if ((result.rowCount ?? 0) === 0) return 'not_found';
    return 'revoked';
  }

  async updateOwnedApiKeyMetadata(
    userId: string,
    id: string,
    patch: ApiKeyMetadataPatch,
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
    if (
      Object.hasOwn(patch, 'description') &&
      patch.description !== undefined
    ) {
      params.push(patch.description);
      assignments.push(`description = $${params.length}`);
    }
    if (assignments.length === 0) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'At least one of label or description is required',
        [{ path: '' }],
      );
    }

    const started = performance.now();
    try {
      const result = await queryPool(
        this.pool,
        `UPDATE api_keys
         SET ${assignments.join(', ')}
         WHERE id = $1 AND user_id = $2
         RETURNING id, user_id, key_id, key_type, key_last4, key_hash, is_active, revoked_at, expires_at, created_at, label, description, allowed_ips, allowed_origins, restriction_mode`,
        params,
      );
      const row = result.rows[0];
      if (row === undefined) {
        return { outcome: 'not_found' };
      }
      return { outcome: 'updated', key: asApiKey(row) };
    } catch (error) {
      return this.fail(started, error, started);
    }
  }

  async rotateOwnedApiKey(
    userId: string,
    id: string,
    { now, expiresAt }: RotateOwnedApiKeyOptions,
    issue: (keyType: 'live' | 'test') => IssuedApiKeyMaterial,
  ): Promise<RotateOwnedApiKeyResult> {
    if (!isUuid(id)) return { outcome: 'not_found' };

    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      const locked = await client.query(
        `SELECT key_type, expires_at::text AS expiry_to_inherit, expires_at <= $3 AS is_expired,
                label, description
         FROM api_keys
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
         FOR UPDATE`,
        [id, userId, now],
      );
      const rawRow = locked.rows[0];
      if (rawRow === undefined) {
        await client.query('ROLLBACK');
        return { outcome: 'not_found' };
      }
      const row = decodeServiceRow(RotateKeyLockRowSchema, rawRow);
      if (expiresAt === undefined && row.is_expired) {
        await client.query('ROLLBACK');
        return { outcome: 'expiry_required' };
      }
      if (row.key_type !== 'live' && row.key_type !== 'test') {
        throw new HttpError(500, 'INTERNAL_ERROR', 'Unexpected error');
      }

      const replacementExpiry =
        expiresAt === undefined ? row.expiry_to_inherit : expiresAt;
      const issued = issue(row.key_type);
      await client.query(
        `UPDATE api_keys SET is_active = false, revoked_at = now() WHERE id = $1`,
        [id],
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
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  async createCreditTransaction(
    userId: string,
    amount: number,
    reason: CreditTransactionReason,
    referenceId: string | null,
    amountCents: number | null = null,
  ): Promise<CreditTransaction> {
    assertValidAmountCents(amountCents);
    const result = await queryPool(
      this.pool,
      `INSERT INTO credit_transactions (user_id, amount, reason, reference_id, amount_cents)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, user_id, amount, amount_cents, reason, reference_id, api_key_id, created_at`,
      [userId, amount, reason, referenceId, amountCents],
    );
    return asCreditTransaction(result.rows[0]);
  }

  async updateCreditBalance(
    userId: string,
    amount: number,
  ): Promise<CreditBalance> {
    const result = await queryPool(
      this.pool,
      `INSERT INTO credit_balances (user_id, balance, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (user_id) DO UPDATE SET
         balance = credit_balances.balance + EXCLUDED.balance,
         updated_at = now()
       RETURNING user_id, balance, updated_at`,
      [userId, amount],
    );
    return asCreditBalance(result.rows[0]);
  }

  async applyCreditTransaction(
    userId: string,
    amount: number,
    reason: CreditTransactionReason,
    referenceId: string | null,
    amountCents: number | null = null,
  ): Promise<CreditMutationResult> {
    assertValidAmountCents(amountCents);
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      await client.query(
        `INSERT INTO credit_balances (user_id, balance, updated_at)
         VALUES ($1, 0, now())
         ON CONFLICT (user_id) DO NOTHING`,
        [userId],
      );

      const balance = await client.query(
        `SELECT balance FROM credit_balances WHERE user_id = $1 FOR UPDATE`,
        [userId],
      );
      const previousBalance = readBalanceValue(balance.rows[0], 0);

      if (referenceId !== null) {
        const duplicate = await client.query(
          `SELECT id, amount, amount_cents FROM credit_transactions
           WHERE user_id = $1 AND reason = $2 AND reference_id = $3 LIMIT 1`,
          [userId, reason, referenceId],
        );
        if (duplicate.rows[0] !== undefined) {
          const existing = decodeServiceRow(
            ExistingCreditTxRowSchema,
            duplicate.rows[0],
          );
          if (
            existing.amount !== amount ||
            existing.amount_cents !== amountCents
          ) {
            throw new HttpError(
              409,
              'PAYMENT_REFERENCE_CONFLICT',
              'Reference was already used for a different purchase',
            );
          }
          throw new HttpError(
            409,
            'DUPLICATE_TRANSACTION',
            'This transaction was already applied',
          );
        }
      }

      const transaction = await client.query(
        `INSERT INTO credit_transactions (user_id, amount, reason, reference_id, amount_cents)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, user_id, amount, amount_cents, reason, reference_id, api_key_id, created_at`,
        [userId, amount, reason, referenceId, amountCents],
      );

      const updated = await client.query(
        `UPDATE credit_balances SET balance = balance + $2, updated_at = now()
         WHERE user_id = $1
         RETURNING user_id, balance, updated_at`,
        [userId, amount],
      );

      await client.query('COMMIT');

      return {
        transaction: asCreditTransaction(transaction.rows[0]),
        previousBalance,
        newBalance: readBalanceValue(updated.rows[0], previousBalance + amount),
      };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  async deductCreditsWithLedger(
    userId: string,
    amount: number,
    referenceId: string,
    apiKeyId: string | null,
  ): Promise<CreditDeductionResult> {
    if (!Number.isFinite(amount) || amount < 0) {
      throw new HttpError(500, 'INTERNAL_ERROR', 'Invalid metering cost');
    }

    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      await client.query(
        `INSERT INTO credit_balances (user_id, balance, updated_at)
         VALUES ($1, 0, now())
         ON CONFLICT (user_id) DO NOTHING`,
        [userId],
      );

      const balance = await client.query(
        `SELECT balance FROM credit_balances WHERE user_id = $1 FOR UPDATE`,
        [userId],
      );
      const previousBalance = readBalanceValue(balance.rows[0], 0);

      const duplicate = await client.query(
        `SELECT id FROM credit_transactions
         WHERE user_id = $1 AND reason = 'api_call' AND reference_id = $2 LIMIT 1`,
        [userId, referenceId],
      );
      if (duplicate.rows.length > 0) {
        await client.query('COMMIT');
        return { newBalance: previousBalance, duplicate: true };
      }

      if (previousBalance < amount) {
        throw new HttpError(
          409,
          'INSUFFICIENT_CREDITS',
          'Insufficient credits at settlement',
        );
      }

      await client.query(
        `INSERT INTO credit_transactions (user_id, amount, reason, reference_id, api_key_id)
         VALUES ($1, $2, 'api_call', $3, $4)`,
        [userId, -amount, referenceId, apiKeyId],
      );

      const updated = await client.query(
        `UPDATE credit_balances SET balance = balance - $2, updated_at = now()
         WHERE user_id = $1
         RETURNING user_id, balance, updated_at`,
        [userId, amount],
      );
      await client.query('COMMIT');

      return {
        newBalance: readBalanceValue(updated.rows[0], previousBalance - amount),
        duplicate: false,
      };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  async applyMockPayment(
    request: MockPaymentRequest,
  ): Promise<MockPaymentResult> {
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      await client.query(
        `INSERT INTO credit_balances (user_id, balance, updated_at)
         VALUES ($1, 0, now())
         ON CONFLICT (user_id) DO NOTHING`,
        [request.userId],
      );
      const balance = await client.query(
        `SELECT balance FROM credit_balances WHERE user_id = $1 FOR UPDATE`,
        [request.userId],
      );
      const currentBalance = readBalanceValue(balance.rows[0], 0);

      const previous = await client.query(
        `SELECT pack_id, credits, status, previous_balance, new_balance
         FROM sandbox_payments WHERE user_id = $1 AND reference_id = $2`,
        [request.userId, request.referenceId],
      );
      if (previous.rows[0] !== undefined) {
        const existing = decodeServiceRow(
          SandboxPaymentRowSchema,
          previous.rows[0],
        );
        if (
          existing.pack_id !== request.packId ||
          existing.credits !== request.credits
        ) {
          throw new HttpError(
            409,
            'PAYMENT_REFERENCE_CONFLICT',
            'Reference was already used for a different pack',
          );
        }
        const priorResult: MockPaymentResult = {
          outcome: existing.status,
          referenceId: request.referenceId,
          packId: request.packId,
          creditsAdded: existing.credits,
          previousBalance: existing.previous_balance ?? currentBalance,
          newBalance: existing.new_balance ?? currentBalance,
        };
        await client.query('COMMIT');
        return priorResult;
      }

      await client.query(
        `INSERT INTO sandbox_payments (user_id, reference_id, pack_id, credits, status)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          request.userId,
          request.referenceId,
          request.packId,
          request.credits,
          request.outcome,
        ],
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
        [
          request.userId,
          request.credits,
          `mock:${request.referenceId}`,
          request.amountCents,
        ],
      );
      const updated = await client.query(
        `UPDATE credit_balances SET balance = balance + $2, updated_at = now()
         WHERE user_id = $1
         RETURNING balance`,
        [request.userId, request.credits],
      );
      const newBalance = readBalanceValue(
        updated.rows[0],
        currentBalance + request.credits,
      );
      await client.query(
        `UPDATE sandbox_payments SET previous_balance = $1, new_balance = $2
         WHERE user_id = $3 AND reference_id = $4`,
        [currentBalance, newBalance, request.userId, request.referenceId],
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
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  async createSession(input: NewSession): Promise<UserSession> {
    const started = performance.now();
    try {
      const result = await queryPool(
        this.pool,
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
        ],
      );
      return asUserSession(result.rows[0]);
    } catch (error) {
      return this.fail(started, error, started);
    }
  }

  async resolveSession(
    secretDigest: string,
    now: Date,
  ): Promise<ResolvedSession | null> {
    const started = performance.now();
    try {
      const result = await queryPool(
        this.pool,
        `SELECT ${SESSION_COLUMNS_QUALIFIED}, ${RESOLVED_SESSION_USER_COLUMNS}
         FROM user_sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.secret_digest = $1
           AND s.revoked_at IS NULL
           AND s.idle_expires_at > $2
           AND s.absolute_expires_at > $2
           AND s.security_version = u.security_version
         LIMIT 1`,
        [secretDigest, now],
      );
      return result.rows[0] ? asResolvedSession(result.rows[0]) : null;
    } catch (error) {
      return this.fail(started, error, started);
    }
  }

  async renewSession(
    id: string,
    now: Date,
    idleExpiresAt: Date,
  ): Promise<UserSession | null> {
    const started = performance.now();
    try {
      const result = await queryPool(
        this.pool,
        `UPDATE user_sessions s
         SET last_activity_at = $2, idle_expires_at = $3
         WHERE s.id = $1
           AND s.revoked_at IS NULL
           AND s.idle_expires_at > $2
           AND s.absolute_expires_at > $2
           AND s.security_version = (SELECT security_version FROM users WHERE id = s.user_id)
         RETURNING ${SESSION_COLUMNS}`,
        [id, now, idleExpiresAt],
      );
      return result.rows[0] ? asUserSession(result.rows[0]) : null;
    } catch (error) {
      return this.fail(started, error, started);
    }
  }

  async revokeSession(
    id: string,
    userId: string,
    reason: SessionRevocationReason,
    now: Date,
  ): Promise<SessionRevokeResult> {
    const started = performance.now();
    try {
      const updated = await queryPool(
        this.pool,
        `UPDATE user_sessions
         SET revoked_at = $3, revocation_reason = $4
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
         RETURNING id`,
        [id, userId, now, reason],
      );
      if (updated.rowCount) return 'revoked';

      const existing = await queryPool(
        this.pool,
        `SELECT 1 FROM user_sessions WHERE id = $1 AND user_id = $2`,
        [id, userId],
      );
      return existing.rowCount ? 'already_revoked' : 'not_found';
    } catch (error) {
      return this.fail(started, error, started);
    }
  }

  async revokeAllSessions(
    userId: string,
    reason: SessionRevocationReason,
    now: Date,
  ): Promise<void> {
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');
      await client.query(
        `UPDATE users SET security_version = security_version + 1, updated_at = $2 WHERE id = $1`,
        [userId, now],
      );
      await client.query(
        `UPDATE user_sessions
         SET revoked_at = $2, revocation_reason = $3
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId, now, reason],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  async listLiveSessions(userId: string, now: Date): Promise<UserSession[]> {
    const started = performance.now();
    try {
      const result = await queryPool(
        this.pool,
        `SELECT ${SESSION_COLUMNS_QUALIFIED}
         FROM user_sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.user_id = $1
           AND s.revoked_at IS NULL
           AND s.idle_expires_at > $2
           AND s.absolute_expires_at > $2
           AND s.security_version = u.security_version
         ORDER BY s.last_activity_at DESC, s.id DESC`,
        [userId, now],
      );
      return result.rows.map(asUserSession);
    } catch (error) {
      return this.fail(started, error, started);
    }
  }

  async createPreAuthContext(
    secretDigest: string,
    expiresAt: Date,
  ): Promise<void> {
    const started = performance.now();
    try {
      await queryPool(
        this.pool,
        `INSERT INTO pre_auth_contexts (secret_digest, expires_at)
         VALUES ($1, $2)`,
        [secretDigest, expiresAt],
      );
    } catch (error) {
      this.fail(started, error, started);
    }
  }

  async findPreAuthContext(
    secretDigest: string,
    now: Date,
  ): Promise<PreAuthContext | null> {
    const started = performance.now();
    try {
      const result = await queryPool(
        this.pool,
        `SELECT secret_digest, expires_at
         FROM pre_auth_contexts
         WHERE secret_digest = $1 AND expires_at > $2`,
        [secretDigest, now],
      );
      if (result.rows[0] === undefined) {
        return null;
      }
      const row = decodeServiceRow(PreAuthContextRowSchema, result.rows[0]);
      return {
        secretDigest: row.secret_digest,
        expiresAt: row.expires_at,
      };
    } catch (error) {
      return this.fail(started, error, started);
    }
  }

  async consumePreAuthContext(
    secretDigest: string,
    now: Date,
  ): Promise<boolean> {
    const started = performance.now();
    try {
      const result = await queryPool(
        this.pool,
        `DELETE FROM pre_auth_contexts
         WHERE secret_digest = $1 AND expires_at > $2
         RETURNING secret_digest`,
        [secretDigest, now],
      );
      return (result.rowCount ?? 0) > 0;
    } catch (error) {
      return this.fail(started, error, started);
    }
  }

  async findPreAuthContextRecord(
    secretDigest: string,
  ): Promise<PreAuthContext | null> {
    const started = performance.now();
    try {
      const result = await queryPool(
        this.pool,
        `SELECT secret_digest, expires_at
         FROM pre_auth_contexts
         WHERE secret_digest = $1`,
        [secretDigest],
      );
      if (result.rows[0] === undefined) {
        return null;
      }
      const row = decodeServiceRow(PreAuthContextRowSchema, result.rows[0]);
      return {
        secretDigest: row.secret_digest,
        expiresAt: row.expires_at,
      };
    } catch (error) {
      return this.fail(started, error, started);
    }
  }

  async hasGoogleIdentity(userId: string): Promise<boolean> {
    const started = performance.now();
    try {
      const result = await queryPool(
        this.pool,
        `SELECT 1 FROM google_identities WHERE user_id = $1 LIMIT 1`,
        [userId],
      );
      return (result.rowCount ?? 0) > 0;
    } catch (error) {
      return this.fail(started, error, started);
    }
  }

  async createGoogleAttempt(
    input: CreateGoogleAttemptInput,
  ): Promise<CreateGoogleAttemptOutcome> {
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      const outcome =
        input.binding.kind === 'sign_in'
          ? await this.createSignInGoogleAttempt(client, input, input.binding)
          : await this.createLinkGoogleAttempt(client, input, input.binding);
      if (outcome.outcome === 'created') {
        await client.query('COMMIT');
      } else {
        await client.query('ROLLBACK');
      }
      return outcome;
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  private async createSignInGoogleAttempt(
    client: SqlClient,
    input: CreateGoogleAttemptInput,
    binding: Extract<CreateGoogleAttemptInput['binding'], { kind: 'sign_in' }>,
  ): Promise<CreateGoogleAttemptOutcome> {
    const context = await client.query(
      `SELECT expires_at FROM pre_auth_contexts
       WHERE secret_digest = $1 AND expires_at > $2
       FOR UPDATE`,
      [binding.contextDigest, input.now],
    );
    const contextRow = context.rows[0];
    if (!context.rowCount || contextRow === undefined) {
      return { outcome: 'context_invalid' };
    }
    const bindingExpiry = decodeServiceRow(
      ExpiresAtRowSchema,
      contextRow,
    ).expires_at.getTime();
    const attemptExpiry = new Date(
      Math.min(input.expiresAt.getTime(), bindingExpiry),
    );

    const count = await client.query(
      `SELECT COUNT(*)::int AS count FROM google_attempts
       WHERE context_digest = $1 AND expires_at > $2`,
      [binding.contextDigest, input.now],
    );
    const currentCount =
      count.rows[0] === undefined
        ? 0
        : decodeServiceRow(AttemptCountRowSchema, count.rows[0]).count;
    if (currentCount >= 3) {
      return { outcome: 'limit_exceeded' };
    }

    await client.query(
      `INSERT INTO google_attempts
         (state_digest, context_digest, nonce, encrypted_verifier, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        input.stateDigest,
        binding.contextDigest,
        input.nonce,
        input.encryptedVerifier,
        attemptExpiry,
      ],
    );
    return { outcome: 'created', expiresAt: attemptExpiry };
  }

  private async createLinkGoogleAttempt(
    client: SqlClient,
    input: CreateGoogleAttemptInput,
    binding: Extract<CreateGoogleAttemptInput['binding'], { kind: 'link' }>,
  ): Promise<CreateGoogleAttemptOutcome> {
    const userRes = await client.query(
      `SELECT security_version, google_link_revision FROM users WHERE id = $1 FOR UPDATE`,
      [binding.userId],
    );
    const userRow = userRes.rows[0];
    if (!userRes.rowCount || userRow === undefined) {
      return { outcome: 'session_invalid' };
    }
    const user = decodeServiceRow(UserSecurityRowSchema, userRow);
    if (user.security_version !== binding.securityVersion) {
      return { outcome: 'session_invalid' };
    }

    const sessionRes = await client.query(
      `SELECT idle_expires_at, absolute_expires_at FROM user_sessions
       WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
         AND idle_expires_at > $3 AND absolute_expires_at > $3
         AND security_version = $4
       FOR UPDATE`,
      [binding.sessionId, binding.userId, input.now, binding.securityVersion],
    );
    const sessionRow = sessionRes.rows[0];
    if (!sessionRes.rowCount || sessionRow === undefined) {
      return { outcome: 'session_invalid' };
    }
    if (user.google_link_revision !== binding.linkRevision) {
      return { outcome: 'revision_changed' };
    }

    const session = decodeServiceRow(SessionExpiryRowSchema, sessionRow);
    const attemptExpiry = new Date(
      Math.min(
        input.expiresAt.getTime(),
        session.idle_expires_at.getTime(),
        session.absolute_expires_at.getTime(),
      ),
    );

    const count = await client.query(
      `SELECT COUNT(*)::int AS count FROM google_attempts
       WHERE session_id = $1 AND expires_at > $2`,
      [binding.sessionId, input.now],
    );
    const currentCount =
      count.rows[0] === undefined
        ? 0
        : decodeServiceRow(AttemptCountRowSchema, count.rows[0]).count;
    if (currentCount >= 3) {
      return { outcome: 'limit_exceeded' };
    }

    await client.query(
      `INSERT INTO google_attempts
         (state_digest, session_id, link_revision, nonce, encrypted_verifier, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        input.stateDigest,
        binding.sessionId,
        binding.linkRevision,
        input.nonce,
        input.encryptedVerifier,
        attemptExpiry,
      ],
    );
    return { outcome: 'created', expiresAt: attemptExpiry };
  }

  async claimGoogleAttempt(
    input: ClaimGoogleAttemptInput,
  ): Promise<ClaimGoogleAttemptOutcome> {
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      const outcome =
        input.binding.kind === 'sign_in'
          ? await this.claimSignInGoogleAttempt(client, input, input.binding)
          : await this.claimLinkGoogleAttempt(client, input, input.binding);
      if (outcome.outcome === 'claimed') {
        await client.query('COMMIT');
      } else {
        await client.query('ROLLBACK');
      }
      return outcome;
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  private async claimSignInGoogleAttempt(
    client: SqlClient,
    input: ClaimGoogleAttemptInput,
    binding: Extract<ClaimGoogleAttemptInput['binding'], { kind: 'sign_in' }>,
  ): Promise<ClaimGoogleAttemptOutcome> {
    const context = await client.query(
      `SELECT expires_at FROM pre_auth_contexts
       WHERE secret_digest = $1 AND expires_at > $2
       FOR UPDATE`,
      [binding.contextDigest, input.now],
    );
    if (!context.rowCount) {
      return { outcome: 'invalid' };
    }

    const attempt = await client.query(
      `SELECT nonce, encrypted_verifier, expires_at
       FROM google_attempts
       WHERE state_digest = $1 AND context_digest = $2 AND expires_at > $3
       FOR UPDATE`,
      [input.stateDigest, binding.contextDigest, input.now],
    );
    const rawAttempt = attempt.rows[0];
    if (rawAttempt === undefined) {
      return { outcome: 'invalid' };
    }
    const row = decodeServiceRow(ClaimSignInAttemptRowSchema, rawAttempt);
    if (row.nonce === null || row.encrypted_verifier === null) {
      return { outcome: 'invalid' };
    }

    await client.query(
      `UPDATE google_attempts
       SET nonce = NULL, encrypted_verifier = NULL
       WHERE state_digest = $1`,
      [input.stateDigest],
    );
    return {
      outcome: 'claimed',
      nonce: row.nonce,
      encryptedVerifier: row.encrypted_verifier,
      linkRevision: null,
      expiresAt: row.expires_at,
    };
  }

  private async claimLinkGoogleAttempt(
    client: SqlClient,
    input: ClaimGoogleAttemptInput,
    binding: Extract<ClaimGoogleAttemptInput['binding'], { kind: 'link' }>,
  ): Promise<ClaimGoogleAttemptOutcome> {
    const userRes = await client.query(
      `SELECT security_version, google_link_revision FROM users WHERE id = $1 FOR UPDATE`,
      [binding.userId],
    );
    const userRow = userRes.rows[0];
    if (!userRes.rowCount || userRow === undefined) {
      return { outcome: 'session_invalid' };
    }
    const user = decodeServiceRow(UserSecurityRowSchema, userRow);

    const sessionRes = await client.query(
      `SELECT 1 FROM user_sessions
       WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
         AND idle_expires_at > $3 AND absolute_expires_at > $3
         AND security_version = $4
       FOR UPDATE`,
      [binding.sessionId, binding.userId, input.now, user.security_version],
    );
    if (!sessionRes.rowCount) {
      return { outcome: 'session_invalid' };
    }

    const attempt = await client.query(
      `SELECT link_revision, nonce, encrypted_verifier, expires_at
       FROM google_attempts
       WHERE state_digest = $1 AND session_id = $2 AND expires_at > $3
       FOR UPDATE`,
      [input.stateDigest, binding.sessionId, input.now],
    );
    const rawAttempt = attempt.rows[0];
    if (rawAttempt === undefined) {
      return { outcome: 'invalid' };
    }
    const row = decodeServiceRow(ClaimLinkAttemptRowSchema, rawAttempt);
    if (
      row.nonce === null ||
      row.encrypted_verifier === null ||
      row.link_revision === null
    ) {
      return { outcome: 'invalid' };
    }
    if (row.link_revision !== user.google_link_revision) {
      return { outcome: 'revision_changed' };
    }

    await client.query(
      `UPDATE google_attempts
       SET nonce = NULL, encrypted_verifier = NULL
       WHERE state_digest = $1`,
      [input.stateDigest],
    );
    return {
      outcome: 'claimed',
      nonce: row.nonce,
      encryptedVerifier: row.encrypted_verifier,
      linkRevision: row.link_revision,
      expiresAt: row.expires_at,
    };
  }

  async publishGoogleCompletion(
    input: PublishGoogleCompletionInput,
  ): Promise<PublishGoogleCompletionOutcome> {
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      const locked = await client.query(
        `SELECT expires_at FROM google_attempts
         WHERE state_digest = $1
           AND expires_at > $2
           AND nonce IS NULL
           AND encrypted_verifier IS NULL
           AND completion_digest IS NULL
         FOR UPDATE`,
        [input.stateDigest, input.now],
      );
      if (!locked.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'invalid' };
      }

      let observedLink: GoogleCompletionProof['observedLink'] = null;
      if (input.observeLink) {
        const linked = await client.query(
          `SELECT g.user_id, u.google_link_revision
           FROM google_identities g
           JOIN users u ON u.id = g.user_id
           WHERE g.issuer = $1 AND g.subject = $2`,
          [input.identity.issuer, input.identity.subject],
        );
        const linkedRow = linked.rows[0];
        if (linked.rowCount && linkedRow !== undefined) {
          const parsedLink = decodeServiceRow(ObservedLinkRowSchema, linkedRow);
          observedLink = {
            userId: parsedLink.user_id,
            revision: parsedLink.google_link_revision,
          };
        }
      }

      const proof: GoogleCompletionProof = {
        identity: input.identity,
        observedLink,
      };
      const updated = await client.query(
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
        ],
      );
      await client.query('COMMIT');
      return {
        outcome: 'published',
        expiresAt: decodeServiceRow(ExpiresAtRowSchema, updated.rows[0])
          .expires_at,
      };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  async consumeGoogleCompletion(
    input: ConsumeGoogleCompletionInput,
  ): Promise<ConsumeGoogleCompletionOutcome> {
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      const outcome =
        input.binding.kind === 'sign_in'
          ? await this.consumeSignInGoogleCompletion(
              client,
              input,
              input.binding,
            )
          : await this.consumeLinkGoogleCompletion(
              client,
              input,
              input.binding,
            );
      if (outcome.outcome === 'consumed') {
        await client.query('COMMIT');
      } else {
        await client.query('ROLLBACK');
      }
      return outcome;
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  private async consumeSignInGoogleCompletion(
    client: SqlClient,
    input: ConsumeGoogleCompletionInput,
    binding: Extract<
      ConsumeGoogleCompletionInput['binding'],
      { kind: 'sign_in' }
    >,
  ): Promise<ConsumeGoogleCompletionOutcome> {
    const context = await client.query(
      `SELECT 1 FROM pre_auth_contexts
       WHERE secret_digest = $1 AND expires_at > $2
       FOR UPDATE`,
      [binding.contextDigest, input.now],
    );
    if (!context.rowCount) {
      return { outcome: 'invalid' };
    }

    const deleted = await client.query(
      `DELETE FROM google_attempts
       WHERE completion_digest = $1 AND context_digest = $2 AND expires_at > $3
       RETURNING completion_proof`,
      [input.completionDigest, binding.contextDigest, input.now],
    );
    const deletedRow = deleted.rows[0];
    if (!deleted.rowCount || deletedRow === undefined) {
      return { outcome: 'invalid' };
    }
    return {
      outcome: 'consumed',
      proof: decodeServiceRow(CompletionProofRowSchema, deletedRow)
        .completion_proof,
    };
  }

  private async consumeLinkGoogleCompletion(
    client: SqlClient,
    input: ConsumeGoogleCompletionInput,
    binding: Extract<ConsumeGoogleCompletionInput['binding'], { kind: 'link' }>,
  ): Promise<ConsumeGoogleCompletionOutcome> {
    const userRes = await client.query(
      `SELECT security_version, google_link_revision FROM users WHERE id = $1 FOR UPDATE`,
      [binding.userId],
    );
    const userRow = userRes.rows[0];
    if (!userRes.rowCount || userRow === undefined) {
      return { outcome: 'session_invalid' };
    }
    const user = decodeServiceRow(UserSecurityRowSchema, userRow);
    if (user.security_version !== binding.securityVersion) {
      return { outcome: 'session_invalid' };
    }

    const sessionRes = await client.query(
      `SELECT 1 FROM user_sessions
       WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
         AND idle_expires_at > $3 AND absolute_expires_at > $3
         AND security_version = $4
       FOR UPDATE`,
      [binding.sessionId, binding.userId, input.now, binding.securityVersion],
    );
    if (!sessionRes.rowCount) {
      return { outcome: 'session_invalid' };
    }

    const attempt = await client.query(
      `SELECT state_digest, link_revision, completion_proof
       FROM google_attempts
       WHERE completion_digest = $1 AND session_id = $2 AND expires_at > $3
       FOR UPDATE`,
      [input.completionDigest, binding.sessionId, input.now],
    );
    const attemptRow = attempt.rows[0];
    if (!attempt.rowCount || attemptRow === undefined) {
      return { outcome: 'invalid' };
    }
    const row = decodeServiceRow(ConsumeLinkAttemptRowSchema, attemptRow);
    if (
      row.link_revision !== binding.linkRevision ||
      user.google_link_revision !== binding.linkRevision
    ) {
      return { outcome: 'revision_changed' };
    }

    await client.query(`DELETE FROM google_attempts WHERE state_digest = $1`, [
      row.state_digest,
    ]);
    return { outcome: 'consumed', proof: row.completion_proof };
  }

  async deleteGoogleAttempt(stateDigest: string): Promise<void> {
    const started = performance.now();
    try {
      await queryPool(
        this.pool,
        `DELETE FROM google_attempts WHERE state_digest = $1`,
        [stateDigest],
      );
    } catch (error) {
      this.fail(started, error, started);
    }
  }

  async completeGoogleSignIn(
    input: CompleteGoogleSignInInput,
  ): Promise<CompleteGoogleSignInOutcome> {
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      const context = await client.query(
        `SELECT expires_at FROM pre_auth_contexts WHERE secret_digest = $1 FOR UPDATE`,
        [input.contextDigest],
      );
      const contextRow = context.rows[0];
      if (!context.rowCount || contextRow === undefined) {
        await client.query('ROLLBACK');
        return { outcome: 'flow_invalid' };
      }
      if (
        decodeServiceRow(ExpiresAtRowSchema, contextRow).expires_at <= input.now
      ) {
        await client.query('ROLLBACK');
        return { outcome: 'context_expired' };
      }

      const deleted = await client.query(
        `DELETE FROM google_attempts
         WHERE completion_digest = $1 AND context_digest = $2 AND expires_at > $3
         RETURNING completion_proof`,
        [input.completionDigest, input.contextDigest, input.now],
      );
      const deletedRow = deleted.rows[0];
      if (!deleted.rowCount || deletedRow === undefined) {
        await client.query('ROLLBACK');
        return { outcome: 'flow_invalid' };
      }

      const proof = decodeServiceRow(
        CompletionProofRowSchema,
        deletedRow,
      ).completion_proof;
      await client.query('SAVEPOINT google_complete_account');

      const resolved =
        proof.observedLink !== null
          ? await this.resolveObservedGoogleSignIn(
              client,
              proof,
              proof.observedLink,
            )
          : await this.registerNewGoogleAccount(client, proof);
      if (resolved.outcome === 'abort') {
        await client.query('ROLLBACK TO SAVEPOINT google_complete_account');
        await client.query('RELEASE SAVEPOINT google_complete_account');
        await client.query('COMMIT');
        return { outcome: resolved.result };
      }
      await client.query('RELEASE SAVEPOINT google_complete_account');

      const sessionRes = await client.query(
        `INSERT INTO user_sessions
           (user_id, secret_digest, security_version, sign_in_method, created_at,
            last_activity_at, idle_expires_at, absolute_expires_at, device_label)
         VALUES ($1, $2, $3, 'google', $4, $5, $6, $7, $8)
         RETURNING ${SESSION_COLUMNS}`,
        [
          resolved.user.id,
          input.secretDigest,
          resolved.user.securityVersion,
          input.now,
          input.now,
          input.idleExpiresAt,
          input.absoluteExpiresAt,
          input.deviceLabel,
        ],
      );
      const consumedContext = await client.query(
        `DELETE FROM pre_auth_contexts WHERE secret_digest = $1`,
        [input.contextDigest],
      );
      if (!consumedContext.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'flow_invalid' };
      }

      await client.query('COMMIT');
      return {
        outcome: resolved.outcome,
        user: resolved.user,
        session: asUserSession(sessionRes.rows[0]),
      };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  private async resolveObservedGoogleSignIn(
    client: SqlClient,
    proof: GoogleCompletionProof,
    observedLink: NonNullable<GoogleCompletionProof['observedLink']>,
  ): Promise<
    | { outcome: 'signed_in'; user: User }
    | { outcome: 'abort'; result: 'flow_invalid' }
  > {
    const userRes = await client.query(
      `SELECT ${USER_COLUMNS} FROM users WHERE id = $1 FOR UPDATE`,
      [observedLink.userId],
    );
    const identityRes = await client.query(
      `SELECT 1 FROM google_identities
       WHERE user_id = $1 AND issuer = $2 AND subject = $3`,
      [observedLink.userId, proof.identity.issuer, proof.identity.subject],
    );
    const existing =
      userRes.rowCount && userRes.rows[0] !== undefined
        ? asUser(userRes.rows[0])
        : null;
    if (
      existing === null ||
      existing.googleLinkRevision !== observedLink.revision ||
      !identityRes.rowCount
    ) {
      return { outcome: 'abort', result: 'flow_invalid' };
    }
    return { outcome: 'signed_in', user: existing };
  }

  private async registerNewGoogleAccount(
    client: SqlClient,
    proof: GoogleCompletionProof,
  ): Promise<
    | { outcome: 'signed_up'; user: User }
    | {
        outcome: 'abort';
        result: 'flow_invalid' | 'email_required' | 'email_in_use';
      }
  > {
    const subjectLinked = await client.query(
      `SELECT 1 FROM google_identities WHERE issuer = $1 AND subject = $2`,
      [proof.identity.issuer, proof.identity.subject],
    );
    if (subjectLinked.rowCount) {
      return { outcome: 'abort', result: 'flow_invalid' };
    }

    const normalizedEmail = proof.identity.emailVerified
      ? tryParseEmail(proof.identity.email)
      : null;
    if (normalizedEmail === null) {
      return { outcome: 'abort', result: 'email_required' };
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
      ],
    );
    const userRow = insertedUser.rows[0];
    if (!insertedUser.rowCount || userRow === undefined) {
      const racedSubject = await client.query(
        `SELECT 1 FROM google_identities WHERE issuer = $1 AND subject = $2`,
        [proof.identity.issuer, proof.identity.subject],
      );
      return {
        outcome: 'abort',
        result: racedSubject.rowCount ? 'flow_invalid' : 'email_in_use',
      };
    }

    const user = asUser(userRow);
    const insertedIdentity = await client.query(
      `INSERT INTO google_identities (user_id, issuer, subject)
       VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING
       RETURNING user_id`,
      [user.id, proof.identity.issuer, proof.identity.subject],
    );
    if (!insertedIdentity.rowCount) {
      return { outcome: 'abort', result: 'flow_invalid' };
    }
    return { outcome: 'signed_up', user };
  }

  async completeGoogleLink(
    input: CompleteGoogleLinkInput,
  ): Promise<CompleteGoogleLinkOutcome> {
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      const userRes = await client.query(
        `SELECT security_version, google_link_revision FROM users WHERE id = $1 FOR UPDATE`,
        [input.userId],
      );
      const userRow = userRes.rows[0];
      if (!userRes.rowCount || userRow === undefined) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }
      const user = decodeServiceRow(UserSecurityRowSchema, userRow);
      if (user.security_version !== input.securityVersion) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }

      const sessionRes = await client.query(
        `SELECT 1 FROM user_sessions
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
           AND idle_expires_at > $3 AND absolute_expires_at > $3
           AND security_version = $4
         FOR UPDATE`,
        [input.sessionId, input.userId, input.now, input.securityVersion],
      );
      if (!sessionRes.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }

      const deleted = await client.query(
        `DELETE FROM google_attempts
         WHERE completion_digest = $1 AND session_id = $2 AND expires_at > $3
         RETURNING link_revision, completion_proof`,
        [input.completionDigest, input.sessionId, input.now],
      );
      const deletedRow = deleted.rows[0];
      if (!deleted.rowCount || deletedRow === undefined) {
        await client.query('ROLLBACK');
        return { outcome: 'flow_invalid' };
      }

      const row = decodeServiceRow(CompleteLinkAttemptRowSchema, deletedRow);
      if (
        row.link_revision === null ||
        row.link_revision !== user.google_link_revision
      ) {
        await client.query('COMMIT');
        return { outcome: 'flow_invalid' };
      }

      const proof = row.completion_proof;
      const existingForUser = await client.query(
        `SELECT issuer, subject FROM google_identities WHERE user_id = $1`,
        [input.userId],
      );
      const rawCurrent = existingForUser.rows[0];
      if (rawCurrent !== undefined) {
        const current = decodeServiceRow(
          GoogleIdentityPairRowSchema,
          rawCurrent,
        );
        await client.query('COMMIT');
        const sameIdentity =
          current.issuer === proof.identity.issuer &&
          current.subject === proof.identity.subject;
        return sameIdentity
          ? { outcome: 'linked' }
          : { outcome: 'link_conflict' };
      }

      const inserted = await client.query(
        `INSERT INTO google_identities (user_id, issuer, subject)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING
         RETURNING user_id`,
        [input.userId, proof.identity.issuer, proof.identity.subject],
      );
      if (!inserted.rowCount) {
        await client.query('COMMIT');
        return { outcome: 'link_conflict' };
      }

      await client.query(
        `UPDATE users
         SET google_link_revision = google_link_revision + 1, updated_at = $2
         WHERE id = $1`,
        [input.userId, input.now],
      );
      await client.query('COMMIT');
      return { outcome: 'linked' };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  async unlinkGoogle(input: UnlinkGoogleInput): Promise<UnlinkGoogleOutcome> {
    let client: SqlClient | undefined;
    let connectedAt: number | undefined;
    const started = performance.now();
    try {
      client = await this.pool.connect();
      connectedAt = performance.now();
      await client.query('BEGIN');

      const userRes = await client.query(
        `SELECT password_hash, security_version FROM users WHERE id = $1 FOR UPDATE`,
        [input.userId],
      );
      const userRow = userRes.rows[0];
      if (!userRes.rowCount || userRow === undefined) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }
      const user = decodeServiceRow(UnlinkUserRowSchema, userRow);
      if (user.security_version !== input.securityVersion) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }

      const sessionRes = await client.query(
        `SELECT 1 FROM user_sessions
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
           AND idle_expires_at > $3 AND absolute_expires_at > $3
           AND security_version = $4
         FOR UPDATE`,
        [input.sessionId, input.userId, input.now, input.securityVersion],
      );
      if (!sessionRes.rowCount) {
        await client.query('ROLLBACK');
        return { outcome: 'session_invalid' };
      }

      if (user.password_hash === null) {
        await client.query('ROLLBACK');
        return { outcome: 'password_required' };
      }

      const deleted = await client.query(
        `DELETE FROM google_identities WHERE user_id = $1 RETURNING user_id`,
        [input.userId],
      );
      if (deleted.rowCount) {
        await client.query(
          `UPDATE users
           SET google_link_revision = google_link_revision + 1, updated_at = $2
           WHERE id = $1`,
          [input.userId, input.now],
        );
      }

      await client.query(
        `UPDATE user_sessions
         SET revoked_at = $2, revocation_reason = 'google_unlink'
         WHERE user_id = $1
           AND id <> $3
           AND sign_in_method = 'google'
           AND revoked_at IS NULL`,
        [input.userId, input.now, input.sessionId],
      );

      await client.query('COMMIT');
      return { outcome: 'unlinked' };
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      return this.fail(started, error, connectedAt);
    } finally {
      client?.release();
    }
  }

  async resolveApiKeyContext(
    keyId: string,
  ): Promise<ResolvedApiKeyContext | null> {
    const started = performance.now();
    try {
      const result = await queryPool(
        this.pool,
        `SELECT ${API_KEY_CONTEXT_COLUMNS}
         FROM api_keys k
         LEFT JOIN users u ON u.id = k.user_id
         LEFT JOIN tiers t ON t.id = u.tier_id
         LEFT JOIN credit_balances cb ON cb.user_id = u.id
         WHERE k.key_id = $1
         LIMIT 1`,
        [keyId],
      );
      if (!result.rows[0]) return null;
      return asResolvedApiKeyContext(result.rows[0]);
    } catch (error) {
      return this.fail(started, error, undefined);
    }
  }

  async touchApiKeyLastUsed(
    id: string,
    now: Date,
    spacerMs: number,
  ): Promise<void> {
    await queryPool(
      this.pool,
      `UPDATE api_keys
       SET last_used_at = $2
       WHERE id = $1
         AND (last_used_at IS NULL OR last_used_at <= $2::timestamptz - ($3 * interval '1 millisecond'))`,
      [id, now, spacerMs],
    );
  }

  private fail(
    started: number,
    error: unknown,
    connectedAt: number | undefined,
  ): never {
    const ended = performance.now();
    const queryStarted = connectedAt ?? ended;
    const meta =
      readDatabaseErrorMeta(error) ??
      describeDatabaseError(error, {
        phase: connectedAt === undefined ? 'connect' : 'query',
        admissionWaitMs: 0,
        connectMs: queryStarted - started,
        queryMs: ended - queryStarted,
      });
    this.logger.error('Service database operation failed', {
      ...meta,
      databaseMs: ended - started,
      ...databasePoolCounts(this.pool),
    });
    const failure =
      error instanceof HttpError
        ? error
        : new HttpError(
            503,
            'UNAVAILABLE',
            'Database unavailable',
            undefined,
            5,
          );
    attachDatabaseErrorMeta(failure, meta);
    throw failure;
  }
}
