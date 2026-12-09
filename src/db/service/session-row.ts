import type { ResolvedSession, SignInMethod, User, UserSession } from './types.ts';

export const SESSION_COLUMNS =
  'id, user_id, security_version, sign_in_method, created_at, last_activity_at, idle_expires_at, absolute_expires_at, revoked_at, revocation_reason, device_label';

export const SESSION_COLUMNS_QUALIFIED = SESSION_COLUMNS.split(', ')
  .map((column) => `s.${column}`)
  .join(', ');

/** The resolved-session query prefixes user columns so both rows fit one result. */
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

export function asUserSession(row: Record<string, unknown>): UserSession {
  return {
    id: row.id as string,
    userId: row.user_id as string,
    securityVersion: Number(row.security_version),
    signInMethod: row.sign_in_method as SignInMethod,
    createdAt: new Date(row.created_at as string),
    lastActivityAt: new Date(row.last_activity_at as string),
    idleExpiresAt: new Date(row.idle_expires_at as string),
    absoluteExpiresAt: new Date(row.absolute_expires_at as string),
    revokedAt: row.revoked_at ? new Date(row.revoked_at as string) : null,
    revocationReason: (row.revocation_reason as string | null | undefined) ?? null,
    deviceLabel: (row.device_label as string | null | undefined) ?? null,
  };
}

export function asResolvedSession(row: Record<string, unknown>): ResolvedSession {
  const user: User = {
    id: row.user_row_id as string,
    email: row.user_email as string,
    tierId: (row.user_tier_id as string | undefined) ?? 'free',
    passwordHash: row.user_password_hash as string | null,
    securityVersion: Number(row.user_security_version),
    googleLinkRevision: Number(row.user_google_link_revision),
    fullName: row.user_full_name as string | null,
    avatarUrl: row.user_avatar_url as string | null,
    createdAt: new Date(row.user_created_at as string),
    updatedAt: new Date(row.user_updated_at as string),
  };
  return { session: asUserSession(row), user };
}
