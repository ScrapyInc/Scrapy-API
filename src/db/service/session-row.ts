import { z } from 'zod';

import { HttpError } from '../../http/errors.ts';
import {
  PgIntSchema,
  PgNullableTimestampSchema,
  PgTimestampSchema,
} from '../rows.ts';
import type { ResolvedSession, User, UserSession } from './types.ts';

export const SESSION_COLUMNS =
  'id, user_id, security_version, sign_in_method, created_at, last_activity_at, idle_expires_at, absolute_expires_at, revoked_at, revocation_reason, device_label';

export const SESSION_COLUMNS_QUALIFIED = SESSION_COLUMNS.split(', ')
  .map((column) => `s.${column}`)
  .join(', ');

export const RESOLVED_SESSION_USER_COLUMNS = [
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
].join(', ');

const SignInMethodSchema = z.enum(['password', 'google']);

const UserSessionRowSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  security_version: PgIntSchema,
  sign_in_method: SignInMethodSchema,
  created_at: PgTimestampSchema,
  last_activity_at: PgTimestampSchema,
  idle_expires_at: PgTimestampSchema,
  absolute_expires_at: PgTimestampSchema,
  revoked_at: PgNullableTimestampSchema,
  revocation_reason: z.string().nullable().optional(),
  device_label: z.string().nullable().optional(),
});

const ResolvedSessionRowSchema = UserSessionRowSchema.extend({
  user_row_id: z.string(),
  user_email: z.string(),
  user_tier_id: z.string().optional(),
  user_password_hash: z.string().nullable(),
  user_security_version: PgIntSchema,
  user_google_link_revision: PgIntSchema,
  user_full_name: z.string().nullable(),
  user_avatar_url: z.string().nullable(),
  user_created_at: PgTimestampSchema,
  user_updated_at: PgTimestampSchema,
});

function invalidSessionRow(): never {
  throw new HttpError(503, 'UNAVAILABLE', 'Database unavailable', undefined, 5);
}

function toUserSession(
  data: z.infer<typeof UserSessionRowSchema>,
): UserSession {
  return {
    id: data.id,
    userId: data.user_id,
    securityVersion: data.security_version,
    signInMethod: data.sign_in_method,
    createdAt: data.created_at,
    lastActivityAt: data.last_activity_at,
    idleExpiresAt: data.idle_expires_at,
    absoluteExpiresAt: data.absolute_expires_at,
    revokedAt: data.revoked_at,
    revocationReason: data.revocation_reason ?? null,
    deviceLabel: data.device_label ?? null,
  };
}

export function asUserSession(row: unknown): UserSession {
  const parsed = UserSessionRowSchema.safeParse(row);
  if (!parsed.success) {
    return invalidSessionRow();
  }
  return toUserSession(parsed.data);
}

export function asResolvedSession(row: unknown): ResolvedSession {
  const parsed = ResolvedSessionRowSchema.safeParse(row);
  if (!parsed.success) {
    return invalidSessionRow();
  }
  const data = parsed.data;
  const user: User = {
    id: data.user_row_id,
    email: data.user_email,
    tierId: data.user_tier_id ?? 'free',
    passwordHash: data.user_password_hash,
    securityVersion: data.user_security_version,
    googleLinkRevision: data.user_google_link_revision,
    fullName: data.user_full_name,
    avatarUrl: data.user_avatar_url,
    createdAt: data.user_created_at,
    updatedAt: data.user_updated_at,
  };
  return { session: toUserSession(data), user };
}
