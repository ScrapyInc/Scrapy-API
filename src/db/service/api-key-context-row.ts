import { z } from 'zod';

import { PgNullableIntSchema, PgTimestampSchema } from '../rows.ts';
import { asApiKey, decodeServiceRow } from './row-decoders.ts';
import type { ResolvedApiKeyContext, Tier, User } from './types.ts';

export const API_KEY_CONTEXT_COLUMNS = [
  'k.id',
  'k.user_id',
  'k.key_id',
  'k.key_type',
  'k.key_last4',
  'k.key_hash',
  'k.is_active',
  'k.revoked_at',
  'k.expires_at',
  'k.created_at',
  'k.label',
  'k.description',
  'k.allowed_ips',
  'k.allowed_origins',
  'k.restriction_mode',
  'k.last_used_at',
  'u.id AS user_row_id',
  'u.email AS user_email',
  'u.tier_id AS user_tier_id',
  'u.password_hash AS user_password_hash',
  'u.security_version AS user_security_version',
  'u.google_link_revision AS user_google_link_revision',
  'u.full_name AS user_full_name',
  'u.avatar_url AS user_avatar_url',
  'u.created_at AS user_created_at',
  'u.updated_at AS user_updated_at',
  't.id AS tier_row_id',
  't.name AS tier_name',
  't.daily_search_cap AS tier_daily_search_cap',
  't.monthly_search_cap AS tier_monthly_search_cap',
  't.credit_per_search AS tier_credit_per_search',
  't.monthly_price_cents AS tier_monthly_price_cents',
  't.created_at AS tier_created_at',
  'cb.balance AS credit_balance',
].join(', ');

const JoinedUserSchema = z.object({
  user_row_id: z.string(),
  user_email: z.string(),
  user_tier_id: z.string().nullable().optional(),
  user_password_hash: z.string().nullable(),
  user_security_version: PgNullableIntSchema,
  user_google_link_revision: PgNullableIntSchema,
  user_full_name: z.string().nullable(),
  user_avatar_url: z.string().nullable(),
  user_created_at: PgTimestampSchema,
  user_updated_at: PgTimestampSchema,
});

const JoinedTierSchema = z.object({
  tier_row_id: z.string(),
  tier_name: z.string(),
  tier_daily_search_cap: PgNullableIntSchema,
  tier_monthly_search_cap: PgNullableIntSchema,
  tier_credit_per_search: PgNullableIntSchema,
  tier_monthly_price_cents: PgNullableIntSchema,
  tier_created_at: PgTimestampSchema,
});

const JoinedEnvelopeSchema = z.object({
  user_row_id: z.string().nullable().optional(),
  tier_row_id: z.string().nullable().optional(),
  credit_balance: PgNullableIntSchema,
});

function decodeJoinedUser(row: unknown): User {
  const data = decodeServiceRow(JoinedUserSchema, row);
  return {
    id: data.user_row_id,
    email: data.user_email,
    tierId: data.user_tier_id ?? 'free',
    passwordHash: data.user_password_hash,
    securityVersion: data.user_security_version ?? 0,
    googleLinkRevision: data.user_google_link_revision ?? 0,
    fullName: data.user_full_name,
    avatarUrl: data.user_avatar_url,
    createdAt: data.user_created_at,
    updatedAt: data.user_updated_at,
  };
}

function decodeJoinedTier(row: unknown): Tier {
  const data = decodeServiceRow(JoinedTierSchema, row);
  return {
    id: data.tier_row_id,
    name: data.tier_name,
    dailySearchCap: data.tier_daily_search_cap,
    monthlySearchCap: data.tier_monthly_search_cap,
    creditPerSearch: data.tier_credit_per_search ?? 0,
    monthlyPriceCents: data.tier_monthly_price_cents ?? 0,
    createdAt: data.tier_created_at,
  };
}

export function asResolvedApiKeyContext(row: unknown): ResolvedApiKeyContext {
  const apiKey = asApiKey(row);
  const envelope = decodeServiceRow(JoinedEnvelopeSchema, row);
  const user = envelope.user_row_id ? decodeJoinedUser(row) : null;
  const tier = envelope.tier_row_id ? decodeJoinedTier(row) : null;
  return {
    apiKey,
    user,
    tier,
    creditBalance: envelope.credit_balance ?? 0,
  };
}
