import { randomUUID } from 'node:crypto';

import { tryParseEmail } from '../../../src/auth/validation.ts';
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
  GoogleCompletionProof,
  IssuedApiKeyMaterial,
  PreAuthContext,
  PublishGoogleCompletionInput,
  PublishGoogleCompletionOutcome,
  ResolvedSession,
  RotateOwnedApiKeyOptions,
  RotateOwnedApiKeyResult,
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
} from '../../../src/db/service/types.ts';
import { HttpError } from '../../../src/http/errors.ts';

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

export interface FakeGoogleAttempt {
  stateDigest: string;
  contextDigest: string | null;
  sessionId: string | null;
  linkRevision: number | null;
  nonce: string | null;
  encryptedVerifier: string | null;
  completionDigest: string | null;
  completionProof: GoogleCompletionProof | null;
  expiresAt: Date;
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
  readonly googleIdentities = new Map<
    string,
    { issuer: 'https://accounts.google.com'; subject: string }
  >();
  readonly googleAttempts = new Map<string, FakeGoogleAttempt>();
  readonly apiKeys: ApiKey[] = [];
  signupCalls = 0;
  signinCalls = 0;
  addPasswordCalls = 0;
  changePasswordCalls = 0;
  findUserByEmailCalls = 0;
  onSignin: (() => void) | null = null;
  onAddPassword: (() => void) | null = null;
  onChangePassword: (() => void) | null = null;
  onCompleteSignIn: (() => void) | null = null;
  onUnlink: (() => void) | null = null;
  private userCounter = 0;
  private sessionCounter = 0;
  private keyClock = 0;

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

  addSession(
    userId: string,
    digest: string,
    overrides: Partial<UserSession> = {},
  ): UserSession {
    this.sessionCounter += 1;
    const user =
      this.users.find((candidate) => candidate.id === userId) ??
      makeUser({ id: userId });
    const session = makeSession({
      id: `session-${this.sessionCounter}`,
      userId,
      securityVersion: user.securityVersion,
      ...overrides,
    });
    this.sessions.push({ session, digest });
    return session;
  }

  async createPreAuthContext(
    secretDigest: string,
    expiresAt: Date,
  ): Promise<void> {
    this.contexts.set(secretDigest, expiresAt);
  }

  async findPreAuthContext(
    secretDigest: string,
    now: Date,
  ): Promise<PreAuthContext | null> {
    const expiresAt = this.contexts.get(secretDigest);
    return expiresAt !== undefined && expiresAt > now
      ? { secretDigest, expiresAt }
      : null;
  }

  async findPreAuthContextRecord(
    secretDigest: string,
  ): Promise<PreAuthContext | null> {
    const expiresAt = this.contexts.get(secretDigest);
    return expiresAt !== undefined ? { secretDigest, expiresAt } : null;
  }

  async consumePreAuthContext(
    secretDigest: string,
    now: Date,
  ): Promise<boolean> {
    if ((await this.findPreAuthContext(secretDigest, now)) === null)
      return false;
    this.contexts.delete(secretDigest);
    return true;
  }

  async hasGoogleIdentity(userId: string): Promise<boolean> {
    return this.googleLinked.has(userId) || this.googleIdentities.has(userId);
  }

  addGoogleIdentity(userId: string, subject: string): void {
    this.googleLinked.add(userId);
    this.googleIdentities.set(userId, {
      issuer: 'https://accounts.google.com',
      subject,
    });
  }

  async createGoogleAttempt(
    input: CreateGoogleAttemptInput,
  ): Promise<CreateGoogleAttemptOutcome> {
    if (input.binding.kind === 'sign_in') {
      const ctxExpiry = this.contexts.get(input.binding.contextDigest);
      if (ctxExpiry === undefined || ctxExpiry <= input.now) {
        return { outcome: 'context_invalid' };
      }
      let active = 0;
      for (const attempt of this.googleAttempts.values()) {
        if (
          attempt.contextDigest === input.binding.contextDigest &&
          attempt.expiresAt > input.now
        ) {
          active += 1;
        }
      }
      if (active >= 3) {
        return { outcome: 'limit_exceeded' };
      }
      const expiresAt = new Date(
        Math.min(input.expiresAt.getTime(), ctxExpiry.getTime()),
      );
      this.googleAttempts.set(input.stateDigest, {
        stateDigest: input.stateDigest,
        contextDigest: input.binding.contextDigest,
        sessionId: null,
        linkRevision: null,
        nonce: input.nonce,
        encryptedVerifier: input.encryptedVerifier,
        completionDigest: null,
        completionProof: null,
        expiresAt,
      });
      return { outcome: 'created', expiresAt };
    }

    const link = input.binding;
    const user = this.users.find((candidate) => candidate.id === link.userId);
    if (user === undefined || user.securityVersion !== link.securityVersion) {
      return { outcome: 'session_invalid' };
    }
    const sessionEntry = this.sessions.find(
      (candidate) =>
        candidate.session.id === link.sessionId &&
        candidate.session.userId === link.userId &&
        candidate.session.revokedAt === null &&
        candidate.session.idleExpiresAt > input.now &&
        candidate.session.absoluteExpiresAt > input.now &&
        candidate.session.securityVersion === user.securityVersion,
    );
    if (sessionEntry === undefined) {
      return { outcome: 'session_invalid' };
    }
    if (user.googleLinkRevision !== link.linkRevision) {
      return { outcome: 'revision_changed' };
    }
    let active = 0;
    for (const attempt of this.googleAttempts.values()) {
      if (
        attempt.sessionId === link.sessionId &&
        attempt.expiresAt > input.now
      ) {
        active += 1;
      }
    }
    if (active >= 3) {
      return { outcome: 'limit_exceeded' };
    }
    const expiresAt = new Date(
      Math.min(
        input.expiresAt.getTime(),
        sessionEntry.session.idleExpiresAt.getTime(),
        sessionEntry.session.absoluteExpiresAt.getTime(),
      ),
    );
    this.googleAttempts.set(input.stateDigest, {
      stateDigest: input.stateDigest,
      contextDigest: null,
      sessionId: link.sessionId,
      linkRevision: link.linkRevision,
      nonce: input.nonce,
      encryptedVerifier: input.encryptedVerifier,
      completionDigest: null,
      completionProof: null,
      expiresAt,
    });
    return { outcome: 'created', expiresAt };
  }

  async claimGoogleAttempt(
    input: ClaimGoogleAttemptInput,
  ): Promise<ClaimGoogleAttemptOutcome> {
    const attempt = this.googleAttempts.get(input.stateDigest);
    if (input.binding.kind === 'sign_in') {
      const ctxExpiry = this.contexts.get(input.binding.contextDigest);
      if (ctxExpiry === undefined || ctxExpiry <= input.now) {
        return { outcome: 'invalid' };
      }
      if (
        attempt === undefined ||
        attempt.contextDigest !== input.binding.contextDigest ||
        attempt.expiresAt <= input.now ||
        attempt.nonce === null ||
        attempt.encryptedVerifier === null
      ) {
        return { outcome: 'invalid' };
      }
      const nonce = attempt.nonce;
      const encryptedVerifier = attempt.encryptedVerifier;
      attempt.nonce = null;
      attempt.encryptedVerifier = null;
      return {
        outcome: 'claimed',
        nonce,
        encryptedVerifier,
        linkRevision: null,
        expiresAt: attempt.expiresAt,
      };
    }

    const link = input.binding;
    const user = this.users.find((candidate) => candidate.id === link.userId);
    if (user === undefined) {
      return { outcome: 'session_invalid' };
    }
    const sessionEntry = this.sessions.find(
      (candidate) =>
        candidate.session.id === link.sessionId &&
        candidate.session.userId === link.userId &&
        candidate.session.revokedAt === null &&
        candidate.session.idleExpiresAt > input.now &&
        candidate.session.absoluteExpiresAt > input.now &&
        candidate.session.securityVersion === user.securityVersion,
    );
    if (sessionEntry === undefined) {
      return { outcome: 'session_invalid' };
    }
    if (
      attempt === undefined ||
      attempt.sessionId !== link.sessionId ||
      attempt.expiresAt <= input.now ||
      attempt.nonce === null ||
      attempt.encryptedVerifier === null ||
      attempt.linkRevision === null
    ) {
      return { outcome: 'invalid' };
    }
    if (attempt.linkRevision !== user.googleLinkRevision) {
      return { outcome: 'revision_changed' };
    }
    const nonce = attempt.nonce;
    const encryptedVerifier = attempt.encryptedVerifier;
    attempt.nonce = null;
    attempt.encryptedVerifier = null;
    return {
      outcome: 'claimed',
      nonce,
      encryptedVerifier,
      linkRevision: attempt.linkRevision,
      expiresAt: attempt.expiresAt,
    };
  }

  async publishGoogleCompletion(
    input: PublishGoogleCompletionInput,
  ): Promise<PublishGoogleCompletionOutcome> {
    const attempt = this.googleAttempts.get(input.stateDigest);
    if (
      attempt === undefined ||
      attempt.expiresAt <= input.now ||
      attempt.nonce !== null ||
      attempt.encryptedVerifier !== null ||
      attempt.completionDigest !== null
    ) {
      return { outcome: 'invalid' };
    }

    let observedLink: GoogleCompletionProof['observedLink'] = null;
    if (input.observeLink) {
      for (const [userId, identity] of this.googleIdentities.entries()) {
        if (
          identity.issuer === input.identity.issuer &&
          identity.subject === input.identity.subject
        ) {
          const owner = this.users.find((candidate) => candidate.id === userId);
          if (owner !== undefined) {
            observedLink = { userId, revision: owner.googleLinkRevision };
          }
          break;
        }
      }
    }

    attempt.completionDigest = input.completionDigest;
    attempt.completionProof = { identity: input.identity, observedLink };
    attempt.expiresAt = new Date(
      Math.min(
        attempt.expiresAt.getTime(),
        input.completionExpiresAt.getTime(),
      ),
    );
    return { outcome: 'published', expiresAt: attempt.expiresAt };
  }

  async consumeGoogleCompletion(
    input: ConsumeGoogleCompletionInput,
  ): Promise<ConsumeGoogleCompletionOutcome> {
    let found: FakeGoogleAttempt | undefined;
    for (const attempt of this.googleAttempts.values()) {
      if (attempt.completionDigest === input.completionDigest) {
        found = attempt;
        break;
      }
    }
    if (input.binding.kind === 'sign_in') {
      const ctxExpiry = this.contexts.get(input.binding.contextDigest);
      if (ctxExpiry === undefined || ctxExpiry <= input.now) {
        return { outcome: 'invalid' };
      }
      if (
        found === undefined ||
        found.contextDigest !== input.binding.contextDigest ||
        found.expiresAt <= input.now ||
        found.completionProof === null
      ) {
        return { outcome: 'invalid' };
      }
      this.googleAttempts.delete(found.stateDigest);
      return { outcome: 'consumed', proof: found.completionProof };
    }

    const link = input.binding;
    const user = this.users.find((candidate) => candidate.id === link.userId);
    if (user === undefined || user.securityVersion !== link.securityVersion) {
      return { outcome: 'session_invalid' };
    }
    const sessionEntry = this.sessions.find(
      (candidate) =>
        candidate.session.id === link.sessionId &&
        candidate.session.userId === link.userId &&
        candidate.session.revokedAt === null &&
        candidate.session.idleExpiresAt > input.now &&
        candidate.session.absoluteExpiresAt > input.now &&
        candidate.session.securityVersion === user.securityVersion,
    );
    if (sessionEntry === undefined) {
      return { outcome: 'session_invalid' };
    }
    if (
      found === undefined ||
      found.sessionId !== link.sessionId ||
      found.expiresAt <= input.now ||
      found.completionProof === null
    ) {
      return { outcome: 'invalid' };
    }
    if (
      found.linkRevision !== link.linkRevision ||
      user.googleLinkRevision !== link.linkRevision
    ) {
      return { outcome: 'revision_changed' };
    }
    this.googleAttempts.delete(found.stateDigest);
    return { outcome: 'consumed', proof: found.completionProof };
  }

  async deleteGoogleAttempt(stateDigest: string): Promise<void> {
    this.googleAttempts.delete(stateDigest);
  }

  async completeGoogleSignIn(
    input: CompleteGoogleSignInInput,
  ): Promise<CompleteGoogleSignInOutcome> {
    this.onCompleteSignIn?.();
    const ctxExpiry = this.contexts.get(input.contextDigest);
    if (ctxExpiry === undefined) {
      return { outcome: 'flow_invalid' };
    }
    if (ctxExpiry <= input.now) {
      return { outcome: 'context_expired' };
    }

    let found: FakeGoogleAttempt | undefined;
    for (const attempt of this.googleAttempts.values()) {
      if (attempt.completionDigest === input.completionDigest) {
        found = attempt;
        break;
      }
    }
    if (
      found === undefined ||
      found.contextDigest !== input.contextDigest ||
      found.expiresAt <= input.now ||
      found.completionProof === null
    ) {
      return { outcome: 'flow_invalid' };
    }

    const proof = found.completionProof;
    this.googleAttempts.delete(found.stateDigest);

    let user: User;
    let outcome: 'signed_in' | 'signed_up';

    if (proof.observedLink !== null) {
      const observed = proof.observedLink;
      const existing = this.users.find(
        (candidate) => candidate.id === observed.userId,
      );
      const linkedIdentity = this.googleIdentities.get(observed.userId);
      if (
        existing === undefined ||
        existing.googleLinkRevision !== observed.revision ||
        linkedIdentity === undefined ||
        linkedIdentity.issuer !== proof.identity.issuer ||
        linkedIdentity.subject !== proof.identity.subject
      ) {
        return { outcome: 'flow_invalid' };
      }
      user = existing;
      outcome = 'signed_in';
    } else {
      for (const identity of this.googleIdentities.values()) {
        if (
          identity.issuer === proof.identity.issuer &&
          identity.subject === proof.identity.subject
        ) {
          return { outcome: 'flow_invalid' };
        }
      }
      const normalizedEmail = proof.identity.emailVerified
        ? tryParseEmail(proof.identity.email)
        : null;
      if (normalizedEmail === null) {
        return { outcome: 'email_required' };
      }
      if (this.users.some((candidate) => candidate.email === normalizedEmail)) {
        return { outcome: 'email_in_use' };
      }
      user = this.addUser({
        email: normalizedEmail,
        passwordHash: null,
        googleLinkRevision: 1,
        fullName: proof.identity.name ?? null,
        avatarUrl: proof.identity.picture ?? null,
      });
      this.addGoogleIdentity(user.id, proof.identity.subject);
      outcome = 'signed_up';
    }

    const session = this.addSession(user.id, input.secretDigest, {
      signInMethod: 'google',
      createdAt: input.now,
      lastActivityAt: input.now,
      idleExpiresAt: input.idleExpiresAt,
      absoluteExpiresAt: input.absoluteExpiresAt,
      deviceLabel: input.deviceLabel,
    });
    this.contexts.delete(input.contextDigest);
    return { outcome, user, session };
  }

  async completeGoogleLink(
    input: CompleteGoogleLinkInput,
  ): Promise<CompleteGoogleLinkOutcome> {
    const user = this.users.find((candidate) => candidate.id === input.userId);
    if (user === undefined || user.securityVersion !== input.securityVersion) {
      return { outcome: 'session_invalid' };
    }
    const sessionEntry = this.sessions.find(
      (candidate) =>
        candidate.session.id === input.sessionId &&
        candidate.session.userId === input.userId &&
        candidate.session.revokedAt === null &&
        candidate.session.idleExpiresAt > input.now &&
        candidate.session.absoluteExpiresAt > input.now &&
        candidate.session.securityVersion === user.securityVersion,
    );
    if (sessionEntry === undefined) {
      return { outcome: 'session_invalid' };
    }

    let found: FakeGoogleAttempt | undefined;
    for (const attempt of this.googleAttempts.values()) {
      if (attempt.completionDigest === input.completionDigest) {
        found = attempt;
        break;
      }
    }
    if (
      found === undefined ||
      found.sessionId !== input.sessionId ||
      found.expiresAt <= input.now ||
      found.completionProof === null
    ) {
      return { outcome: 'flow_invalid' };
    }

    const proof = found.completionProof;
    this.googleAttempts.delete(found.stateDigest);

    if (
      found.linkRevision === null ||
      found.linkRevision !== user.googleLinkRevision
    ) {
      return { outcome: 'flow_invalid' };
    }

    const existingForUser = this.googleIdentities.get(user.id);
    if (existingForUser !== undefined) {
      if (
        existingForUser.issuer === proof.identity.issuer &&
        existingForUser.subject === proof.identity.subject
      ) {
        return { outcome: 'linked' };
      }
      return { outcome: 'link_conflict' };
    }

    for (const [ownerId, identity] of this.googleIdentities.entries()) {
      if (
        ownerId !== user.id &&
        identity.issuer === proof.identity.issuer &&
        identity.subject === proof.identity.subject
      ) {
        return { outcome: 'link_conflict' };
      }
    }

    this.addGoogleIdentity(user.id, proof.identity.subject);
    user.googleLinkRevision += 1;
    user.updatedAt = input.now;
    return { outcome: 'linked' };
  }

  async unlinkGoogle(input: UnlinkGoogleInput): Promise<UnlinkGoogleOutcome> {
    this.onUnlink?.();
    const user = this.users.find((candidate) => candidate.id === input.userId);
    if (user === undefined || user.securityVersion !== input.securityVersion) {
      return { outcome: 'session_invalid' };
    }
    const sessionEntry = this.sessions.find(
      (candidate) =>
        candidate.session.id === input.sessionId &&
        candidate.session.userId === input.userId &&
        candidate.session.revokedAt === null &&
        candidate.session.idleExpiresAt > input.now &&
        candidate.session.absoluteExpiresAt > input.now &&
        candidate.session.securityVersion === user.securityVersion,
    );
    if (sessionEntry === undefined) {
      return { outcome: 'session_invalid' };
    }
    if (user.passwordHash === null) {
      return { outcome: 'password_required' };
    }

    const deletedIdentity = this.googleIdentities.delete(user.id);
    const deletedLinkFlag = this.googleLinked.delete(user.id);
    if (deletedIdentity || deletedLinkFlag) {
      user.googleLinkRevision += 1;
      user.updatedAt = input.now;
    }

    for (const candidate of this.sessions) {
      if (
        candidate.session.userId === user.id &&
        candidate.session.id !== input.sessionId &&
        candidate.session.signInMethod === 'google' &&
        candidate.session.revokedAt === null
      ) {
        candidate.session.revokedAt = input.now;
        candidate.session.revocationReason = 'google_unlink';
      }
    }
    return { outcome: 'unlinked' };
  }

  async findUserByEmail(email: string): Promise<User | null> {
    this.findUserByEmailCalls += 1;
    return this.users.find((user) => user.email === email) ?? null;
  }

  async resolveSession(
    secretDigest: string,
    now: Date,
  ): Promise<ResolvedSession | null> {
    const found = this.sessions.find((entry) => entry.digest === secretDigest);
    if (found === undefined) return null;
    const { session } = found;
    const user = this.users.find(
      (candidate) => candidate.id === session.userId,
    );
    if (user === undefined) return null;
    if (session.revokedAt !== null) return null;
    if (session.idleExpiresAt <= now || session.absoluteExpiresAt <= now)
      return null;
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

    const user = this.users.find(
      (candidate) => candidate.email === input.email,
    );
    if (user === undefined) return { outcome: 'credentials_changed' };
    if (user.passwordHash !== input.passwordHash)
      return { outcome: 'credentials_changed' };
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
        candidate.session.securityVersion === input.securityVersion,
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

  async changePassword(
    input: ChangePasswordInput,
  ): Promise<ChangePasswordOutcome> {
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
        candidate.session.securityVersion === input.securityVersion,
    );
    if (entry === undefined) {
      return { outcome: 'session_changed' };
    }
    user.securityVersion += 1;
    user.passwordHash = input.passwordHash;
    user.updatedAt = input.now;
    for (const candidate of this.sessions) {
      if (
        candidate.session.userId === input.userId &&
        candidate.session.revokedAt === null
      ) {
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

  async renewSession(
    id: string,
    now: Date,
    idleExpiresAt: Date,
  ): Promise<UserSession | null> {
    const entry = this.sessions.find(
      (candidate) => candidate.session.id === id,
    );
    if (entry === undefined) return null;
    const { session } = entry;
    const user = this.users.find(
      (candidate) => candidate.id === session.userId,
    );
    if (user === undefined) return null;
    if (session.revokedAt !== null) return null;
    if (session.idleExpiresAt <= now || session.absoluteExpiresAt <= now)
      return null;
    if (session.securityVersion !== user.securityVersion) return null;
    session.lastActivityAt = now;
    session.idleExpiresAt = idleExpiresAt;
    return session;
  }

  async revokeSession(
    id: string,
    userId: string,
    reason: SessionRevocationReason,
    now: Date,
  ): Promise<SessionRevokeResult> {
    const entry = this.sessions.find(
      (candidate) =>
        candidate.session.id === id && candidate.session.userId === userId,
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
    now: Date,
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
          session.securityVersion === user.securityVersion,
      )
      .sort(
        (a, b) =>
          b.lastActivityAt.getTime() - a.lastActivityAt.getTime() ||
          b.id.localeCompare(a.id),
      );
  }

  async withSnapshot<T>(
    fn: (reader: {
      findApiKeysByUserId(userId: string): Promise<ApiKey[]>;
    }) => Promise<T>,
  ): Promise<T> {
    return fn({
      findApiKeysByUserId: async (userId: string) => this.listApiKeys(userId),
    });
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
    this.keyClock += 1;
    const key: ApiKey = {
      id: randomUUID(),
      userId,
      keyId,
      keyType,
      keyLast4,
      keyHash,
      isActive: true,
      revokedAt: null,
      expiresAt,
      createdAt: new Date(
        Date.parse('2026-12-09T10:00:00.000Z') + this.keyClock * 1000,
      ),
      label: metadata.label,
      description: metadata.description,
      allowedIps: null,
      allowedOrigins: null,
      restrictionMode: 'none',
      lastUsedAt: null,
    };
    this.apiKeys.push(key);
    return key;
  }

  async revokeApiKey(keyId: string): Promise<void> {
    const key = this.apiKeys.find((candidate) => candidate.keyId === keyId);
    if (key === undefined) return;
    key.isActive = false;
    key.revokedAt = new Date('2026-12-09T10:00:00.000Z');
  }

  async revokeOwnedApiKey(
    userId: string,
    id: string,
  ): Promise<'revoked' | 'not_found'> {
    const key = this.apiKeys.find(
      (candidate) => candidate.id === id && candidate.userId === userId,
    );
    if (key === undefined) return 'not_found';
    key.isActive = false;
    key.revokedAt = new Date('2026-12-09T10:00:00.000Z');
    return 'revoked';
  }

  async updateOwnedApiKeyMetadata(
    userId: string,
    id: string,
    patch: ApiKeyMetadataPatch,
  ): Promise<UpdateOwnedApiKeyMetadataResult> {
    const key = this.apiKeys.find(
      (candidate) => candidate.id === id && candidate.userId === userId,
    );
    if (key === undefined) {
      return { outcome: 'not_found' };
    }
    if (Object.hasOwn(patch, 'label') && patch.label !== undefined) {
      key.label = patch.label;
    }
    if (
      Object.hasOwn(patch, 'description') &&
      patch.description !== undefined
    ) {
      key.description = patch.description;
    }
    return { outcome: 'updated', key: { ...key } };
  }

  async rotateOwnedApiKey(
    userId: string,
    id: string,
    { now, expiresAt }: RotateOwnedApiKeyOptions,
    issue: (keyType: 'live' | 'test') => IssuedApiKeyMaterial,
  ): Promise<RotateOwnedApiKeyResult> {
    const key = this.apiKeys.find(
      (candidate) =>
        candidate.id === id &&
        candidate.userId === userId &&
        candidate.revokedAt === null,
    );
    if (key === undefined) return { outcome: 'not_found' };
    if (
      expiresAt === undefined &&
      key.expiresAt !== null &&
      key.expiresAt <= now
    ) {
      return { outcome: 'expiry_required' };
    }
    if (key.keyType !== 'live' && key.keyType !== 'test') {
      throw new HttpError(500, 'INTERNAL_ERROR', 'Unexpected error');
    }
    const issued = issue(key.keyType);
    const created = await this.createApiKey(
      userId,
      issued.keyId,
      key.keyType,
      issued.keyLast4,
      issued.keyHash,
      expiresAt === undefined ? key.expiresAt : expiresAt,
      { label: key.label, description: key.description },
    );
    key.isActive = false;
    key.revokedAt = now;
    return { outcome: 'rotated', key: created };
  }

  private listApiKeys(userId: string): ApiKey[] {
    return this.apiKeys
      .filter((key) => key.userId === userId)
      .sort(
        (left, right) =>
          right.createdAt.getTime() - left.createdAt.getTime() ||
          right.id.localeCompare(left.id),
      );
  }

  async touchApiKeyLastUsed(
    id: string,
    now: Date,
    spacerMs: number,
  ): Promise<void> {
    const key = this.apiKeys.find((k) => k.id === id);
    if (!key) return;
    if (
      key.lastUsedAt === null ||
      now.getTime() - key.lastUsedAt.getTime() >= spacerMs
    ) {
      key.lastUsedAt = now;
    }
  }

  toServiceStore(): ServiceStore {
    return this as unknown as ServiceStore;
  }
}
