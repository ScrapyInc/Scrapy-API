import { nextRenewalAt } from '../../auth/session.ts';
import type { ServiceStore, User, UserSession } from '../../db/service/types.ts';
import type { RequestAuth } from '../../http/session-middleware.ts';

export interface SessionUserView {
  id: string;
  email: string;
  tier: string;
  fullName: string | null;
  avatarUrl: string | null;
}

export interface SessionInfoView {
  id: string;
  lastActivityAt: string;
  idleExpiresAt: string;
  absoluteExpiresAt: string;
  nextRenewalAt: string;
}

export interface SessionEnvelopeView {
  user: SessionUserView;
  session: SessionInfoView;
  hasPassword: boolean;
  googleLinked: boolean;
}

export function toSessionUser(user: User): SessionUserView {
  return {
    id: user.id,
    email: user.email,
    tier: user.tierId,
    fullName: user.fullName,
    avatarUrl: user.avatarUrl,
  };
}

export function toSessionInfo(session: UserSession): SessionInfoView {
  return {
    id: session.id,
    lastActivityAt: session.lastActivityAt.toISOString(),
    idleExpiresAt: session.idleExpiresAt.toISOString(),
    absoluteExpiresAt: session.absoluteExpiresAt.toISOString(),
    nextRenewalAt: nextRenewalAt(session.lastActivityAt).toISOString(),
  };
}

/** The one session envelope shape; deliberately has no `memberships` field. */
export async function buildSessionEnvelope(
  store: Pick<ServiceStore, 'hasGoogleIdentity'>,
  auth: RequestAuth
): Promise<SessionEnvelopeView> {
  return {
    user: toSessionUser(auth.user),
    session: toSessionInfo(auth.session),
    hasPassword: auth.user.passwordHash !== null,
    googleLinked: await store.hasGoogleIdentity(auth.user.id),
  };
}
