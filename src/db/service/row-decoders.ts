import { z } from 'zod';

import { HttpError } from '../../http/errors.ts';
import {
  PgIntSchema,
  PgNullableIntSchema,
  PgNullableTimestampSchema,
  PgTimestampSchema,
} from '../rows.ts';
import type {
  ApiKey,
  CreditBalance,
  CreditTransaction,
  Tier,
  User,
} from './types.ts';

const CreditTransactionReasonSchema = z.enum([
  'topup',
  'x402_topup',
  'mock_topup',
  'api_call',
]);

const ApiKeyTypeSchema = z.enum(['live', 'test']);
const ApiKeyRestrictionModeSchema = z.enum(['none', 'ip', 'origin', 'both']);

const UserRowSchema = z.object({
  id: z.string(),
  email: z.string(),
  tier_id: z.string().optional(),
  password_hash: z.string().nullable(),
  security_version: PgIntSchema,
  google_link_revision: PgIntSchema,
  full_name: z.string().nullable(),
  avatar_url: z.string().nullable(),
  created_at: PgTimestampSchema,
  updated_at: PgTimestampSchema,
});

const ApiKeyRowSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  key_id: z.string(),
  key_type: ApiKeyTypeSchema,
  key_last4: z.string(),
  key_hash: z.string(),
  is_active: z.boolean(),
  revoked_at: PgNullableTimestampSchema,
  expires_at: PgNullableTimestampSchema,
  created_at: PgTimestampSchema,
  label: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  allowed_ips: z.array(z.string()).nullable().optional(),
  allowed_origins: z.array(z.string()).nullable().optional(),
  restriction_mode: ApiKeyRestrictionModeSchema,
  last_used_at: PgNullableTimestampSchema,
});

const TierRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  daily_search_cap: PgNullableIntSchema,
  monthly_search_cap: PgNullableIntSchema,
  credit_per_search: PgIntSchema,
  monthly_price_cents: PgIntSchema,
  created_at: PgTimestampSchema,
});

const CreditBalanceRowSchema = z.object({
  user_id: z.string(),
  balance: PgIntSchema,
  updated_at: PgTimestampSchema,
});

const CreditTransactionRowSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  amount: PgIntSchema,
  amount_cents: PgNullableIntSchema,
  reason: CreditTransactionReasonSchema,
  reference_id: z.string().nullable().optional(),
  api_key_id: z.string().nullable().optional(),
  created_at: PgTimestampSchema,
});

export const BalanceOnlyRowSchema = z.object({
  balance: PgIntSchema,
});

export const ExpiresAtRowSchema = z.object({
  expires_at: PgTimestampSchema,
});

export const PreAuthContextRowSchema = z.object({
  secret_digest: z.string(),
  expires_at: PgTimestampSchema,
});

export function decodeServiceRow<T>(schema: z.ZodType<T>, row: unknown): T {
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

export function asUser(row: unknown): User {
  const data = decodeServiceRow(UserRowSchema, row);
  return {
    id: data.id,
    email: data.email,
    tierId: data.tier_id ?? 'free',
    passwordHash: data.password_hash,
    securityVersion: data.security_version,
    googleLinkRevision: data.google_link_revision,
    fullName: data.full_name,
    avatarUrl: data.avatar_url,
    createdAt: data.created_at,
    updatedAt: data.updated_at,
  };
}

export function asApiKey(row: unknown): ApiKey {
  const data = decodeServiceRow(ApiKeyRowSchema, row);
  return {
    id: data.id,
    userId: data.user_id,
    keyId: data.key_id,
    keyType: data.key_type,
    keyLast4: data.key_last4,
    keyHash: data.key_hash,
    isActive: data.is_active,
    revokedAt: data.revoked_at,
    expiresAt: data.expires_at,
    createdAt: data.created_at,
    label: data.label ?? null,
    description: data.description ?? null,
    allowedIps: data.allowed_ips ?? null,
    allowedOrigins: data.allowed_origins ?? null,
    restrictionMode: data.restriction_mode,
    lastUsedAt: data.last_used_at,
  };
}

export function asTier(row: unknown): Tier {
  const data = decodeServiceRow(TierRowSchema, row);
  return {
    id: data.id,
    name: data.name,
    dailySearchCap: data.daily_search_cap,
    monthlySearchCap: data.monthly_search_cap,
    creditPerSearch: data.credit_per_search,
    monthlyPriceCents: data.monthly_price_cents,
    createdAt: data.created_at,
  };
}

export function asCreditBalance(row: unknown): CreditBalance {
  const data = decodeServiceRow(CreditBalanceRowSchema, row);
  return {
    userId: data.user_id,
    balance: data.balance,
    updatedAt: data.updated_at,
  };
}

export function asCreditTransaction(row: unknown): CreditTransaction {
  const data = decodeServiceRow(CreditTransactionRowSchema, row);
  return {
    id: data.id,
    userId: data.user_id,
    amount: data.amount,
    amountCents: data.amount_cents,
    reason: data.reason,
    referenceId: data.reference_id ?? null,
    apiKeyId: data.api_key_id ?? null,
    createdAt: data.created_at,
  };
}
