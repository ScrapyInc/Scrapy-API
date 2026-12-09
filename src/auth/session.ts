import { createHash, randomBytes } from 'node:crypto';

import type {
  NewSession,
  ResolvedSession,
  SessionRevocationReason,
  SessionRevokeResult,
  SignInMethod,
  UserSession,
} from '../db/service/types.ts';

export const SESSION_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_ABSOLUTE_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_RENEWAL_THROTTLE_MS = 5 * 60 * 1000;

export type DeviceLabel =
  | 'Windows'
  | 'macOS'
  | 'Linux'
  | 'Android'
  | 'iPhone'
  | 'iPad'
  | 'Other'
  | 'Unknown';

export interface SessionTimes {
  createdAt: Date;
  lastActivityAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

export interface IssueSessionInput {
  userId: string;
  securityVersion: number;
  signInMethod: SignInMethod;
  userAgent?: string | null;
}

export interface IssuedSession {
  secret: string;
  session: UserSession;
}

export interface RenewedSession {
  session: UserSession;
  extended: boolean;
}

/** The persistence subset the session core needs. */
export interface SessionStore {
  createSession(input: NewSession): Promise<UserSession>;
  resolveSession(secretDigest: string, now: Date): Promise<ResolvedSession | null>;
  renewSession(id: string, now: Date, idleExpiresAt: Date): Promise<UserSession | null>;
  revokeSession(
    id: string,
    userId: string,
    reason: SessionRevocationReason,
    now: Date
  ): Promise<SessionRevokeResult>;
  revokeAllSessions(userId: string, reason: SessionRevocationReason, now: Date): Promise<void>;
  listLiveSessions(userId: string, now: Date): Promise<UserSession[]>;
}

export function generateSessionSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function isSessionSecret(value: string): boolean {
  return SESSION_SECRET_PATTERN.test(value);
}

/** Only the hex digest is persisted; the raw secret exists only in the cookie. */
export function digestSessionSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function sessionTimes(now: Date): SessionTimes {
  return {
    createdAt: now,
    lastActivityAt: now,
    idleExpiresAt: new Date(now.getTime() + SESSION_IDLE_MS),
    absoluteExpiresAt: new Date(now.getTime() + SESSION_ABSOLUTE_MS),
  };
}

export function nextRenewalAt(lastActivityAt: Date): Date {
  return new Date(lastActivityAt.getTime() + SESSION_RENEWAL_THROTTLE_MS);
}

export function shouldRenew(lastActivityAt: Date, now: Date): boolean {
  return now.getTime() - lastActivityAt.getTime() >= SESSION_RENEWAL_THROTTLE_MS;
}

/** Renewal extends the idle window but never past the absolute deadline. */
export function renewedIdleExpiry(now: Date, absoluteExpiresAt: Date): Date {
  return new Date(
    Math.min(now.getTime() + SESSION_IDLE_MS, absoluteExpiresAt.getTime())
  );
}

export function deviceLabelForUserAgent(userAgent: string | null | undefined): DeviceLabel {
  if (userAgent === null || userAgent === undefined || userAgent.trim().length === 0) {
    return 'Unknown';
  }
  if (/iPad/i.test(userAgent) || (/Macintosh/i.test(userAgent) && /Mobile\/\w+/i.test(userAgent))) {
    return 'iPad';
  }
  if (/iPhone|iPod/i.test(userAgent)) return 'iPhone';
  if (/Android/i.test(userAgent)) return 'Android';
  if (/Windows/i.test(userAgent)) return 'Windows';
  if (/Macintosh|Mac OS X/i.test(userAgent)) return 'macOS';
  if (/Linux|X11/i.test(userAgent)) return 'Linux';
  return 'Other';
}

/**
 * Session policy on top of the persistence store. Every method reads the
 * clock through `now` so throttling and expiry are testable.
 */
export class SessionService {
  private readonly store: SessionStore;
  private readonly now: () => Date;

  constructor(store: SessionStore, now: () => Date = () => new Date()) {
    this.store = store;
    this.now = now;
  }

  async issue(input: IssueSessionInput): Promise<IssuedSession> {
    const now = this.now();
    const secret = generateSessionSecret();
    const times = sessionTimes(now);
    const session = await this.store.createSession({
      userId: input.userId,
      secretDigest: digestSessionSecret(secret),
      securityVersion: input.securityVersion,
      signInMethod: input.signInMethod,
      deviceLabel: deviceLabelForUserAgent(input.userAgent),
      ...times,
    });
    return { secret, session };
  }

  async resolve(secret: string): Promise<ResolvedSession | null> {
    if (!isSessionSecret(secret)) return null;
    return this.store.resolveSession(digestSessionSecret(secret), this.now());
  }

  async renew(session: UserSession): Promise<RenewedSession | null> {
    const now = this.now();
    if (!shouldRenew(session.lastActivityAt, now)) {
      return { session, extended: false };
    }
    const renewed = await this.store.renewSession(
      session.id,
      now,
      renewedIdleExpiry(now, session.absoluteExpiresAt)
    );
    return renewed ? { session: renewed, extended: true } : null;
  }

  async revokeCurrent(
    session: UserSession,
    reason: SessionRevocationReason = 'sign_out'
  ): Promise<SessionRevokeResult> {
    return this.store.revokeSession(session.id, session.userId, reason, this.now());
  }

  async revokeOwned(
    sessionId: string,
    userId: string,
    reason: SessionRevocationReason = 'sign_out'
  ): Promise<SessionRevokeResult> {
    return this.store.revokeSession(sessionId, userId, reason, this.now());
  }

  async revokeAll(
    userId: string,
    reason: SessionRevocationReason = 'sign_out_all'
  ): Promise<void> {
    await this.store.revokeAllSessions(userId, reason, this.now());
  }

  async list(userId: string): Promise<UserSession[]> {
    return this.store.listLiveSessions(userId, this.now());
  }
}
