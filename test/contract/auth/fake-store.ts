import type {
  AddPasswordInput,
  AddPasswordOutcome,
  ChangePasswordInput,
  ChangePasswordOutcome,
  PreAuthContext,
  ResolvedSession,
  ServiceStore,
  SessionRevocationReason,
  SessionRevokeResult,
  SignInOutcome,
  SignInPasswordInput,
  SignupOutcome,
  SignupPasswordInput,
  User,
  UserSession,
} from '../../../src/db/service/types.ts';

export function makeUser(overrides: Partial<User> = {}): User {
  const now = new Date('2026-12-09T10:00:00.000Z');
  return {
    id: 'user-1',
    email: 'dev@example.com',
    tierId: 'free',
    passwordHash: null,
    securityVersion: 0,
    googleLinkRevision: 0,
    fullName: null,
    avatarUrl: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export function makeSession(overrides: Partial<UserSession> = {}): UserSession {
  const now = new Date('2026-12-09T10:00:00.000Z');
  return {
    id: 'session-1',
    userId: 'user-1',
    securityVersion: 0,
    signInMethod: 'password',
    createdAt: now,
    lastActivityAt: now,
    idleExpiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
    absoluteExpiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
    revokedAt: null,
    revocationReason: null,
    deviceLabel: 'Windows',
    ...overrides,
  };
}

/**
 * In-memory `ServiceStore` for HTTP contract tests. It mirrors the observable
 * transaction outcomes: one context can be consumed exactly once, and an
 * email can be registered exactly once.
 */
export class FakeAuthStore {
  readonly users: User[] = [];
  readonly sessions: Array<{ session: UserSession; digest: string }> = [];
  readonly contexts = new Map<string, Date>();
  readonly googleLinked = new Set<string>();
  signupCalls = 0;
  signinCalls = 0;
  addPasswordCalls = 0;
  changePasswordCalls = 0;
  findUserByEmailCalls = 0;
  onSignin: (() => void) | null = null;
  onAddPassword: (() => void) | null = null;
  onChangePassword: (() => void) | null = null;
  private userCounter = 0;
  private sessionCounter = 0;

  addUser(overrides: Partial<User> = {}): User {
    this.userCounter += 1;
    const user = makeUser({
      id: `user-${this.userCounter}`,
      email: `user-${this.userCounter}@example.com`,
      ...overrides,
    });
    this.users.push(user);
    return user;
  }

  addSession(userId: string, digest: string, overrides: Partial<UserSession> = {}): UserSession {
    this.sessionCounter += 1;
    const user = this.users.find((candidate) => candidate.id === userId) ?? makeUser({ id: userId });
    const session = makeSession({
      id: `session-${this.sessionCounter}`,
      userId,
      securityVersion: user.securityVersion,
      ...overrides,
    });
    this.sessions.push({ session, digest });
    return session;
  }

  async createPreAuthContext(secretDigest: string, expiresAt: Date): Promise<void> {
    this.contexts.set(secretDigest, expiresAt);
  }

  async findPreAuthContext(secretDigest: string, now: Date): Promise<PreAuthContext | null> {
    const expiresAt = this.contexts.get(secretDigest);
    return expiresAt !== undefined && expiresAt > now ? { secretDigest, expiresAt } : null;
  }

  async findPreAuthContextRecord(secretDigest: string): Promise<PreAuthContext | null> {
    const expiresAt = this.contexts.get(secretDigest);
    return expiresAt !== undefined ? { secretDigest, expiresAt } : null;
  }

  async consumePreAuthContext(secretDigest: string, now: Date): Promise<boolean> {
    if ((await this.findPreAuthContext(secretDigest, now)) === null) return false;
    this.contexts.delete(secretDigest);
    return true;
  }

  async hasGoogleIdentity(userId: string): Promise<boolean> {
    return this.googleLinked.has(userId);
  }

  async findUserByEmail(email: string): Promise<User | null> {
    this.findUserByEmailCalls += 1;
    return this.users.find((user) => user.email === email) ?? null;
  }

  async resolveSession(secretDigest: string, now: Date): Promise<ResolvedSession | null> {
    const found = this.sessions.find((entry) => entry.digest === secretDigest);
    if (found === undefined) return null;
    const { session } = found;
    const user = this.users.find((candidate) => candidate.id === session.userId);
    if (user === undefined) return null;
    if (session.revokedAt !== null) return null;
    if (session.idleExpiresAt <= now || session.absoluteExpiresAt <= now) return null;
    if (session.securityVersion !== user.securityVersion) return null;
    return { user: { ...user }, session: { ...session } };
  }

  async signupWithPassword(input: SignupPasswordInput): Promise<SignupOutcome> {
    this.signupCalls += 1;
    if (this.users.some((user) => user.email === input.email)) {
      return { outcome: 'email_conflict' };
    }
    if (input.contextDigest !== null) {
      const expiresAt = this.contexts.get(input.contextDigest);
      if (expiresAt === undefined || expiresAt <= input.now) {
        return { outcome: 'context_changed' };
      }
    }

    const user = this.addUser({
      email: input.email,
      passwordHash: input.passwordHash,
      fullName: input.fullName,
    });
    if (input.contextDigest !== null) this.contexts.delete(input.contextDigest);
    const session = this.addSession(user.id, input.secretDigest, {
      signInMethod: 'password',
      createdAt: input.now,
      lastActivityAt: input.now,
      idleExpiresAt: input.idleExpiresAt,
      absoluteExpiresAt: input.absoluteExpiresAt,
      deviceLabel: input.deviceLabel,
    });
    return { outcome: 'created', user, session };
  }

  async signinWithPassword(input: SignInPasswordInput): Promise<SignInOutcome> {
    this.signinCalls += 1;
    this.onSignin?.();
    if (input.contextDigest !== null) {
      const expiresAt = this.contexts.get(input.contextDigest);
      if (expiresAt === undefined || expiresAt <= input.now) {
        return { outcome: 'context_changed' };
      }
    }

    const user = this.users.find((candidate) => candidate.email === input.email);
    if (user === undefined) return { outcome: 'credentials_changed' };
    if (user.passwordHash !== input.passwordHash) return { outcome: 'credentials_changed' };
    if (user.securityVersion !== input.securityVersion) {
      return { outcome: 'credentials_changed' };
    }

    if (input.contextDigest !== null) this.contexts.delete(input.contextDigest);
    const session = this.addSession(user.id, input.secretDigest, {
      signInMethod: 'password',
      createdAt: input.now,
      lastActivityAt: input.now,
      idleExpiresAt: input.idleExpiresAt,
      absoluteExpiresAt: input.absoluteExpiresAt,
      deviceLabel: input.deviceLabel,
    });
    return { outcome: 'signed_in', user, session };
  }

  async addPassword(input: AddPasswordInput): Promise<AddPasswordOutcome> {
    this.addPasswordCalls += 1;
    this.onAddPassword?.();
    const user = this.users.find((candidate) => candidate.id === input.userId);
    if (user === undefined || user.securityVersion !== input.securityVersion) {
      return { outcome: 'session_changed' };
    }
    const entry = this.sessions.find(
      (candidate) =>
        candidate.session.id === input.sessionId &&
        candidate.session.userId === input.userId &&
        candidate.session.revokedAt === null &&
        candidate.session.idleExpiresAt > input.now &&
        candidate.session.absoluteExpiresAt > input.now &&
        candidate.session.securityVersion === input.securityVersion
    );
    if (entry === undefined) {
      return { outcome: 'session_changed' };
    }
    if (user.passwordHash !== null) {
      return { outcome: 'password_already_set' };
    }
    user.passwordHash = input.passwordHash;
    user.updatedAt = input.now;
    return { outcome: 'added' };
  }

  async changePassword(input: ChangePasswordInput): Promise<ChangePasswordOutcome> {
    this.changePasswordCalls += 1;
    this.onChangePassword?.();
    const user = this.users.find((candidate) => candidate.id === input.userId);
    if (user === undefined) {
      return { outcome: 'session_changed' };
    }
    if (user.passwordHash !== input.observedPasswordHash) {
      return { outcome: 'password_changed' };
    }
    if (user.securityVersion !== input.securityVersion) {
      return { outcome: 'session_changed' };
    }
    const entry = this.sessions.find(
      (candidate) =>
        candidate.session.id === input.sessionId &&
        candidate.session.userId === input.userId &&
        candidate.session.revokedAt === null &&
        candidate.session.idleExpiresAt > input.now &&
        candidate.session.absoluteExpiresAt > input.now &&
        candidate.session.securityVersion === input.securityVersion
    );
    if (entry === undefined) {
      return { outcome: 'session_changed' };
    }
    user.securityVersion += 1;
    user.passwordHash = input.passwordHash;
    user.updatedAt = input.now;
    for (const candidate of this.sessions) {
      if (candidate.session.userId === input.userId && candidate.session.revokedAt === null) {
        candidate.session.revokedAt = input.now;
        candidate.session.revocationReason = 'password_change';
      }
    }
    const session = this.addSession(user.id, input.secretDigest, {
      signInMethod: 'password',
      createdAt: input.now,
      lastActivityAt: input.now,
      idleExpiresAt: input.idleExpiresAt,
      absoluteExpiresAt: input.absoluteExpiresAt,
      deviceLabel: input.deviceLabel,
    });
    return { outcome: 'changed', session };
  }

  async renewSession(id: string, now: Date, idleExpiresAt: Date): Promise<UserSession | null> {
    const entry = this.sessions.find((candidate) => candidate.session.id === id);
    if (entry === undefined) return null;
    const { session } = entry;
    const user = this.users.find((candidate) => candidate.id === session.userId);
    if (user === undefined) return null;
    if (session.revokedAt !== null) return null;
    if (session.idleExpiresAt <= now || session.absoluteExpiresAt <= now) return null;
    if (session.securityVersion !== user.securityVersion) return null;
    session.lastActivityAt = now;
    session.idleExpiresAt = idleExpiresAt;
    return session;
  }

  async revokeSession(
    id: string,
    userId: string,
    reason: SessionRevocationReason,
    now: Date
  ): Promise<SessionRevokeResult> {
    const entry = this.sessions.find(
      (candidate) => candidate.session.id === id && candidate.session.userId === userId
    );
    if (entry === undefined) return 'not_found';
    if (entry.session.revokedAt !== null) return 'already_revoked';
    entry.session.revokedAt = now;
    entry.session.revocationReason = reason;
    return 'revoked';
  }

  async revokeAllSessions(
    userId: string,
    reason: SessionRevocationReason,
    now: Date
  ): Promise<void> {
    const user = this.users.find((candidate) => candidate.id === userId);
    if (user !== undefined) user.securityVersion += 1;
    for (const { session } of this.sessions) {
      if (session.userId !== userId || session.revokedAt !== null) continue;
      session.revokedAt = now;
      session.revocationReason = reason;
    }
  }

  async listLiveSessions(userId: string, now: Date): Promise<UserSession[]> {
    const user = this.users.find((candidate) => candidate.id === userId);
    if (user === undefined) return [];
    return this.sessions
      .map((entry) => entry.session)
      .filter(
        (session) =>
          session.userId === userId &&
          session.revokedAt === null &&
          session.idleExpiresAt > now &&
          session.absoluteExpiresAt > now &&
          session.securityVersion === user.securityVersion
      )
      .sort(
        (a, b) =>
          b.lastActivityAt.getTime() - a.lastActivityAt.getTime() ||
          b.id.localeCompare(a.id)
      );
  }

  toServiceStore(): ServiceStore {
    return this as unknown as ServiceStore;
  }
}
