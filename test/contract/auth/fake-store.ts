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
} from '../../../src/db/service/types.ts';
import {
  createStubServiceReader,
  createStubServiceStore,
} from '../../helpers/store-stubs.ts';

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

  createPreAuthContext(secretDigest: string, expiresAt: Date): Promise<void> {
    this.contexts.set(secretDigest, expiresAt);
    return Promise.resolve();
  }

  findPreAuthContext(
    secretDigest: string,
    now: Date,
  ): Promise<PreAuthContext | null> {
    const expiresAt = this.contexts.get(secretDigest);
    return Promise.resolve(
      expiresAt !== undefined && expiresAt > now
        ? { secretDigest, expiresAt }
        : null,
    );
  }

  findPreAuthContextRecord(
    secretDigest: string,
  ): Promise<PreAuthContext | null> {
    const expiresAt = this.contexts.get(secretDigest);
    return Promise.resolve(
      expiresAt !== undefined ? { secretDigest, expiresAt } : null,
    );
  }

  async consumePreAuthContext(
    secretDigest: string,
    now: Date,
  ): Promise<boolean> {
    if ((await this.findPreAuthContext(secretDigest, now)) === null) {
      return false;
    }
    this.contexts.delete(secretDigest);
    return true;
  }

  hasGoogleIdentity(userId: string): Promise<boolean> {
    return Promise.resolve(
      this.googleLinked.has(userId) || this.googleIdentities.has(userId),
    );
  }

  addGoogleIdentity(userId: string, subject: string): void {
    this.googleLinked.add(userId);
    this.googleIdentities.set(userId, {
      issuer: 'https://accounts.google.com',
      subject,
    });
  }

  createGoogleAttempt(
    input: CreateGoogleAttemptInput,
  ): Promise<CreateGoogleAttemptOutcome> {
    if (input.binding.kind === 'sign_in') {
      return Promise.resolve(
        this.createSignInGoogleAttempt(input, input.binding.contextDigest),
      );
    }
    return Promise.resolve(this.createLinkGoogleAttempt(input, input.binding));
  }

  private createSignInGoogleAttempt(
    input: CreateGoogleAttemptInput,
    contextDigest: string,
  ): CreateGoogleAttemptOutcome {
    const ctxExpiry = this.contexts.get(contextDigest);
    if (ctxExpiry === undefined || ctxExpiry <= input.now) {
      return { outcome: 'context_invalid' };
    }
    let active = 0;
    for (const attempt of this.googleAttempts.values()) {
      if (
        attempt.contextDigest === contextDigest &&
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
      contextDigest,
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

  private createLinkGoogleAttempt(
    input: CreateGoogleAttemptInput,
    link: Extract<CreateGoogleAttemptInput['binding'], { kind: 'link' }>,
  ): CreateGoogleAttemptOutcome {
    const user = this.users.find((candidate) => candidate.id === link.userId);
    if (user === undefined || user.securityVersion !== link.securityVersion) {
      return { outcome: 'session_invalid' };
    }
    const sessionEntry = this.findLiveSessionEntry(
      link.sessionId,
      link.userId,
      input.now,
      user.securityVersion,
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

  claimGoogleAttempt(
    input: ClaimGoogleAttemptInput,
  ): Promise<ClaimGoogleAttemptOutcome> {
    const attempt = this.googleAttempts.get(input.stateDigest);
    if (input.binding.kind === 'sign_in') {
      const ctxExpiry = this.contexts.get(input.binding.contextDigest);
      if (ctxExpiry === undefined || ctxExpiry <= input.now) {
        return Promise.resolve({ outcome: 'invalid' });
      }
      if (
        attempt === undefined ||
        attempt.contextDigest !== input.binding.contextDigest ||
        attempt.expiresAt <= input.now ||
        attempt.nonce === null ||
        attempt.encryptedVerifier === null
      ) {
        return Promise.resolve({ outcome: 'invalid' });
      }
      const nonce = attempt.nonce;
      const encryptedVerifier = attempt.encryptedVerifier;
      attempt.nonce = null;
      attempt.encryptedVerifier = null;
      return Promise.resolve({
        outcome: 'claimed',
        nonce,
        encryptedVerifier,
        linkRevision: null,
        expiresAt: attempt.expiresAt,
      });
    }

    const link = input.binding;
    const user = this.users.find((candidate) => candidate.id === link.userId);
    if (user === undefined) {
      return Promise.resolve({ outcome: 'session_invalid' });
    }
    const sessionEntry = this.findLiveSessionEntry(
      link.sessionId,
      link.userId,
      input.now,
      user.securityVersion,
    );
    if (sessionEntry === undefined) {
      return Promise.resolve({ outcome: 'session_invalid' });
    }
    if (
      attempt === undefined ||
      attempt.sessionId !== link.sessionId ||
      attempt.expiresAt <= input.now ||
      attempt.nonce === null ||
      attempt.encryptedVerifier === null ||
      attempt.linkRevision === null
    ) {
      return Promise.resolve({ outcome: 'invalid' });
    }
    if (attempt.linkRevision !== user.googleLinkRevision) {
      return Promise.resolve({ outcome: 'revision_changed' });
    }
    const nonce = attempt.nonce;
    const encryptedVerifier = attempt.encryptedVerifier;
    attempt.nonce = null;
    attempt.encryptedVerifier = null;
    return Promise.resolve({
      outcome: 'claimed',
      nonce,
      encryptedVerifier,
      linkRevision: attempt.linkRevision,
      expiresAt: attempt.expiresAt,
    });
  }

  publishGoogleCompletion(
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
      return Promise.resolve({ outcome: 'invalid' });
    }

    let observedLink: GoogleCompletionProof['observedLink'] = null;
    if (input.observeLink) {
      for (const [userId, identity] of this.googleIdentities.entries()) {
        if (identity.subject === input.identity.subject) {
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
    return Promise.resolve({
      outcome: 'published',
      expiresAt: attempt.expiresAt,
    });
  }

  consumeGoogleCompletion(
    input: ConsumeGoogleCompletionInput,
  ): Promise<ConsumeGoogleCompletionOutcome> {
    const found = this.findAttemptByCompletionDigest(input.completionDigest);
    if (input.binding.kind === 'sign_in') {
      const ctxExpiry = this.contexts.get(input.binding.contextDigest);
      if (ctxExpiry === undefined || ctxExpiry <= input.now) {
        return Promise.resolve({ outcome: 'invalid' });
      }
      if (
        found === undefined ||
        found.contextDigest !== input.binding.contextDigest ||
        found.expiresAt <= input.now ||
        found.completionProof === null
      ) {
        return Promise.resolve({ outcome: 'invalid' });
      }
      this.googleAttempts.delete(found.stateDigest);
      return Promise.resolve({
        outcome: 'consumed',
        proof: found.completionProof,
      });
    }

    const link = input.binding;
    const user = this.users.find((candidate) => candidate.id === link.userId);
    if (user === undefined || user.securityVersion !== link.securityVersion) {
      return Promise.resolve({ outcome: 'session_invalid' });
    }
    const sessionEntry = this.findLiveSessionEntry(
      link.sessionId,
      link.userId,
      input.now,
      user.securityVersion,
    );
    if (sessionEntry === undefined) {
      return Promise.resolve({ outcome: 'session_invalid' });
    }
    if (
      found === undefined ||
      found.sessionId !== link.sessionId ||
      found.expiresAt <= input.now ||
      found.completionProof === null
    ) {
      return Promise.resolve({ outcome: 'invalid' });
    }
    if (
      found.linkRevision !== link.linkRevision ||
      user.googleLinkRevision !== link.linkRevision
    ) {
      return Promise.resolve({ outcome: 'revision_changed' });
    }
    this.googleAttempts.delete(found.stateDigest);
    return Promise.resolve({
      outcome: 'consumed',
      proof: found.completionProof,
    });
  }

  deleteGoogleAttempt(stateDigest: string): Promise<void> {
    this.googleAttempts.delete(stateDigest);
    return Promise.resolve();
  }

  completeGoogleSignIn(
    input: CompleteGoogleSignInInput,
  ): Promise<CompleteGoogleSignInOutcome> {
    this.onCompleteSignIn?.();
    const ctxExpiry = this.contexts.get(input.contextDigest);
    if (ctxExpiry === undefined) {
      return Promise.resolve({ outcome: 'flow_invalid' });
    }
    if (ctxExpiry <= input.now) {
      return Promise.resolve({ outcome: 'context_expired' });
    }

    const found = this.findAttemptByCompletionDigest(input.completionDigest);
    if (
      found === undefined ||
      found.contextDigest !== input.contextDigest ||
      found.expiresAt <= input.now ||
      found.completionProof === null
    ) {
      return Promise.resolve({ outcome: 'flow_invalid' });
    }

    const proof = found.completionProof;
    this.googleAttempts.delete(found.stateDigest);

    const resolved = this.resolveSignInUser(proof);
    if ('outcome' in resolved) {
      return Promise.resolve(resolved);
    }

    const session = this.addSession(resolved.user.id, input.secretDigest, {
      signInMethod: 'google',
      createdAt: input.now,
      lastActivityAt: input.now,
      idleExpiresAt: input.idleExpiresAt,
      absoluteExpiresAt: input.absoluteExpiresAt,
      deviceLabel: input.deviceLabel,
    });
    this.contexts.delete(input.contextDigest);
    return Promise.resolve({
      outcome: resolved.signInOutcome,
      user: resolved.user,
      session,
    });
  }

  completeGoogleLink(
    input: CompleteGoogleLinkInput,
  ): Promise<CompleteGoogleLinkOutcome> {
    const user = this.users.find((candidate) => candidate.id === input.userId);
    if (user === undefined || user.securityVersion !== input.securityVersion) {
      return Promise.resolve({ outcome: 'session_invalid' });
    }
    const sessionEntry = this.findLiveSessionEntry(
      input.sessionId,
      input.userId,
      input.now,
      user.securityVersion,
    );
    if (sessionEntry === undefined) {
      return Promise.resolve({ outcome: 'session_invalid' });
    }

    const found = this.findAttemptByCompletionDigest(input.completionDigest);
    if (
      found === undefined ||
      found.sessionId !== input.sessionId ||
      found.expiresAt <= input.now ||
      found.completionProof === null
    ) {
      return Promise.resolve({ outcome: 'flow_invalid' });
    }

    const proof = found.completionProof;
    this.googleAttempts.delete(found.stateDigest);

    if (
      found.linkRevision === null ||
      found.linkRevision !== user.googleLinkRevision
    ) {
      return Promise.resolve({ outcome: 'flow_invalid' });
    }

    const existingForUser = this.googleIdentities.get(user.id);
    if (existingForUser !== undefined) {
      const sameIdentity = existingForUser.subject === proof.identity.subject;
      return Promise.resolve({
        outcome: sameIdentity ? 'linked' : 'link_conflict',
      });
    }

    const otherOwner = this.findIdentityOwner(
      proof.identity.issuer,
      proof.identity.subject,
    );
    if (otherOwner !== undefined && otherOwner !== user.id) {
      return Promise.resolve({ outcome: 'link_conflict' });
    }

    this.addGoogleIdentity(user.id, proof.identity.subject);
    user.googleLinkRevision += 1;
    user.updatedAt = input.now;
    return Promise.resolve({ outcome: 'linked' });
  }

  unlinkGoogle(input: UnlinkGoogleInput): Promise<UnlinkGoogleOutcome> {
    this.onUnlink?.();
    const user = this.users.find((candidate) => candidate.id === input.userId);
    if (user === undefined || user.securityVersion !== input.securityVersion) {
      return Promise.resolve({ outcome: 'session_invalid' });
    }
    const sessionEntry = this.findLiveSessionEntry(
      input.sessionId,
      input.userId,
      input.now,
      user.securityVersion,
    );
    if (sessionEntry === undefined) {
      return Promise.resolve({ outcome: 'session_invalid' });
    }
    if (user.passwordHash === null) {
      return Promise.resolve({ outcome: 'password_required' });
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
    return Promise.resolve({ outcome: 'unlinked' });
  }

  private findLiveSessionEntry(
    sessionId: string,
    userId: string,
    now: Date,
    securityVersion: number,
  ) {
    return this.sessions.find(
      (candidate) =>
        candidate.session.id === sessionId &&
        candidate.session.userId === userId &&
        candidate.session.revokedAt === null &&
        candidate.session.idleExpiresAt > now &&
        candidate.session.absoluteExpiresAt > now &&
        candidate.session.securityVersion === securityVersion,
    );
  }

  private findAttemptByCompletionDigest(
    completionDigest: string,
  ): FakeGoogleAttempt | undefined {
    for (const attempt of this.googleAttempts.values()) {
      if (attempt.completionDigest === completionDigest) {
        return attempt;
      }
    }
    return undefined;
  }

  private findIdentityOwner(
    issuer: string,
    subject: string,
  ): string | undefined {
    for (const [ownerId, identity] of this.googleIdentities.entries()) {
      if (identity.issuer === issuer && identity.subject === subject) {
        return ownerId;
      }
    }
    return undefined;
  }

  private resolveSignInUser(
    proof: GoogleCompletionProof,
  ):
    | { outcome: 'flow_invalid' | 'email_required' | 'email_in_use' }
    | { user: User; signInOutcome: 'signed_in' | 'signed_up' } {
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
        linkedIdentity.subject !== proof.identity.subject
      ) {
        return { outcome: 'flow_invalid' };
      }
      return { user: existing, signInOutcome: 'signed_in' };
    }
    if (
      this.findIdentityOwner(proof.identity.issuer, proof.identity.subject) !==
      undefined
    ) {
      return { outcome: 'flow_invalid' };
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
    const created = this.addUser({
      email: normalizedEmail,
      passwordHash: null,
      googleLinkRevision: 1,
      fullName: proof.identity.name ?? null,
      avatarUrl: proof.identity.picture ?? null,
    });
    this.addGoogleIdentity(created.id, proof.identity.subject);
    return { user: created, signInOutcome: 'signed_up' };
  }

  findUserByEmail(email: string): Promise<User | null> {
    this.findUserByEmailCalls += 1;
    return Promise.resolve(
      this.users.find((user) => user.email === email) ?? null,
    );
  }

  resolveSession(
    secretDigest: string,
    now: Date,
  ): Promise<ResolvedSession | null> {
    const found = this.sessions.find((entry) => entry.digest === secretDigest);
    if (found === undefined) return Promise.resolve(null);
    const { session } = found;
    const user = this.users.find(
      (candidate) => candidate.id === session.userId,
    );
    if (user === undefined) return Promise.resolve(null);
    if (session.revokedAt !== null) return Promise.resolve(null);
    if (session.idleExpiresAt <= now || session.absoluteExpiresAt <= now) {
      return Promise.resolve(null);
    }
    if (session.securityVersion !== user.securityVersion) {
      return Promise.resolve(null);
    }
    return Promise.resolve({ user: { ...user }, session: { ...session } });
  }

  signupWithPassword(input: SignupPasswordInput): Promise<SignupOutcome> {
    this.signupCalls += 1;
    if (this.users.some((user) => user.email === input.email)) {
      return Promise.resolve({ outcome: 'email_conflict' });
    }
    if (input.contextDigest !== null) {
      const expiresAt = this.contexts.get(input.contextDigest);
      if (expiresAt === undefined || expiresAt <= input.now) {
        return Promise.resolve({ outcome: 'context_changed' });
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
    return Promise.resolve({ outcome: 'created', user, session });
  }

  signinWithPassword(input: SignInPasswordInput): Promise<SignInOutcome> {
    this.signinCalls += 1;
    this.onSignin?.();
    if (input.contextDigest !== null) {
      const expiresAt = this.contexts.get(input.contextDigest);
      if (expiresAt === undefined || expiresAt <= input.now) {
        return Promise.resolve({ outcome: 'context_changed' });
      }
    }

    const user = this.users.find(
      (candidate) => candidate.email === input.email,
    );
    if (user === undefined) {
      return Promise.resolve({ outcome: 'credentials_changed' });
    }
    if (user.passwordHash !== input.passwordHash) {
      return Promise.resolve({ outcome: 'credentials_changed' });
    }
    if (user.securityVersion !== input.securityVersion) {
      return Promise.resolve({ outcome: 'credentials_changed' });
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
    return Promise.resolve({ outcome: 'signed_in', user, session });
  }

  addPassword(input: AddPasswordInput): Promise<AddPasswordOutcome> {
    this.addPasswordCalls += 1;
    this.onAddPassword?.();
    const user = this.users.find((candidate) => candidate.id === input.userId);
    if (user === undefined || user.securityVersion !== input.securityVersion) {
      return Promise.resolve({ outcome: 'session_changed' });
    }
    const entry = this.findLiveSessionEntry(
      input.sessionId,
      input.userId,
      input.now,
      input.securityVersion,
    );
    if (entry === undefined) {
      return Promise.resolve({ outcome: 'session_changed' });
    }
    if (user.passwordHash !== null) {
      return Promise.resolve({ outcome: 'password_already_set' });
    }
    user.passwordHash = input.passwordHash;
    user.updatedAt = input.now;
    return Promise.resolve({ outcome: 'added' });
  }

  changePassword(input: ChangePasswordInput): Promise<ChangePasswordOutcome> {
    this.changePasswordCalls += 1;
    this.onChangePassword?.();
    const user = this.users.find((candidate) => candidate.id === input.userId);
    if (user === undefined) {
      return Promise.resolve({ outcome: 'session_changed' });
    }
    if (user.passwordHash !== input.observedPasswordHash) {
      return Promise.resolve({ outcome: 'password_changed' });
    }
    if (user.securityVersion !== input.securityVersion) {
      return Promise.resolve({ outcome: 'session_changed' });
    }
    const entry = this.findLiveSessionEntry(
      input.sessionId,
      input.userId,
      input.now,
      input.securityVersion,
    );
    if (entry === undefined) {
      return Promise.resolve({ outcome: 'session_changed' });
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
    return Promise.resolve({ outcome: 'changed', session });
  }

  renewSession(
    id: string,
    now: Date,
    idleExpiresAt: Date,
  ): Promise<UserSession | null> {
    const entry = this.sessions.find(
      (candidate) => candidate.session.id === id,
    );
    if (entry === undefined) return Promise.resolve(null);
    const { session } = entry;
    const user = this.users.find(
      (candidate) => candidate.id === session.userId,
    );
    if (user === undefined) return Promise.resolve(null);
    if (session.revokedAt !== null) return Promise.resolve(null);
    if (session.idleExpiresAt <= now || session.absoluteExpiresAt <= now) {
      return Promise.resolve(null);
    }
    if (session.securityVersion !== user.securityVersion) {
      return Promise.resolve(null);
    }
    session.lastActivityAt = now;
    session.idleExpiresAt = idleExpiresAt;
    return Promise.resolve(session);
  }

  revokeSession(
    id: string,
    userId: string,
    reason: SessionRevocationReason,
    now: Date,
  ): Promise<SessionRevokeResult> {
    const entry = this.sessions.find(
      (candidate) =>
        candidate.session.id === id && candidate.session.userId === userId,
    );
    if (entry === undefined) return Promise.resolve('not_found');
    if (entry.session.revokedAt !== null) {
      return Promise.resolve('already_revoked');
    }
    entry.session.revokedAt = now;
    entry.session.revocationReason = reason;
    return Promise.resolve('revoked');
  }

  revokeAllSessions(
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
    return Promise.resolve();
  }

  listLiveSessions(userId: string, now: Date): Promise<UserSession[]> {
    const user = this.users.find((candidate) => candidate.id === userId);
    if (user === undefined) return Promise.resolve([]);
    return Promise.resolve(
      this.sessions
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
        ),
    );
  }

  withSnapshot<T>(fn: (reader: ServiceReader) => Promise<T>): Promise<T> {
    return fn(
      createStubServiceReader({
        findApiKeysByUserId: (userId: string) =>
          Promise.resolve(this.listApiKeys(userId)),
      }),
    );
  }

  createApiKey(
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
    return Promise.resolve(key);
  }

  revokeApiKey(keyId: string): Promise<void> {
    const key = this.apiKeys.find((candidate) => candidate.keyId === keyId);
    if (key === undefined) return Promise.resolve();
    key.isActive = false;
    key.revokedAt = new Date('2026-12-09T10:00:00.000Z');
    return Promise.resolve();
  }

  revokeOwnedApiKey(
    userId: string,
    id: string,
  ): Promise<'revoked' | 'not_found'> {
    const key = this.apiKeys.find(
      (candidate) => candidate.id === id && candidate.userId === userId,
    );
    if (key === undefined) return Promise.resolve('not_found');
    key.isActive = false;
    key.revokedAt = new Date('2026-12-09T10:00:00.000Z');
    return Promise.resolve('revoked');
  }

  updateOwnedApiKeyMetadata(
    userId: string,
    id: string,
    patch: ApiKeyMetadataPatch,
  ): Promise<UpdateOwnedApiKeyMetadataResult> {
    const key = this.apiKeys.find(
      (candidate) => candidate.id === id && candidate.userId === userId,
    );
    if (key === undefined) {
      return Promise.resolve({ outcome: 'not_found' });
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
    return Promise.resolve({ outcome: 'updated', key: { ...key } });
  }

  rotateOwnedApiKey(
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
    if (key === undefined) return Promise.resolve({ outcome: 'not_found' });
    if (
      expiresAt === undefined &&
      key.expiresAt !== null &&
      key.expiresAt <= now
    ) {
      return Promise.resolve({ outcome: 'expiry_required' });
    }
    const issued = issue(key.keyType);
    return this.createApiKey(
      userId,
      issued.keyId,
      key.keyType,
      issued.keyLast4,
      issued.keyHash,
      expiresAt === undefined ? key.expiresAt : expiresAt,
      { label: key.label, description: key.description },
    ).then((created) => {
      key.isActive = false;
      key.revokedAt = now;
      return { outcome: 'rotated' as const, key: created };
    });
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

  touchApiKeyLastUsed(id: string, now: Date, spacerMs: number): Promise<void> {
    const key = this.apiKeys.find((k) => k.id === id);
    if (!key) return Promise.resolve();
    if (
      key.lastUsedAt === null ||
      now.getTime() - key.lastUsedAt.getTime() >= spacerMs
    ) {
      key.lastUsedAt = now;
    }
    return Promise.resolve();
  }

  toServiceStore(): ServiceStore {
    return createStubServiceStore({
      withSnapshot: (fn) => this.withSnapshot(fn),
      createApiKey: (...args) => this.createApiKey(...args),
      revokeApiKey: (...args) => this.revokeApiKey(...args),
      revokeOwnedApiKey: (...args) => this.revokeOwnedApiKey(...args),
      updateOwnedApiKeyMetadata: (...args) =>
        this.updateOwnedApiKeyMetadata(...args),
      rotateOwnedApiKey: (...args) => this.rotateOwnedApiKey(...args),
      resolveSession: (...args) => this.resolveSession(...args),
      renewSession: (...args) => this.renewSession(...args),
      revokeSession: (...args) => this.revokeSession(...args),
      revokeAllSessions: (...args) => this.revokeAllSessions(...args),
      listLiveSessions: (...args) => this.listLiveSessions(...args),
      createPreAuthContext: (...args) => this.createPreAuthContext(...args),
      findPreAuthContext: (...args) => this.findPreAuthContext(...args),
      findPreAuthContextRecord: (...args) =>
        this.findPreAuthContextRecord(...args),
      consumePreAuthContext: (...args) => this.consumePreAuthContext(...args),
      hasGoogleIdentity: (...args) => this.hasGoogleIdentity(...args),
      signupWithPassword: (...args) => this.signupWithPassword(...args),
      findUserByEmail: (...args) => this.findUserByEmail(...args),
      signinWithPassword: (...args) => this.signinWithPassword(...args),
      addPassword: (...args) => this.addPassword(...args),
      changePassword: (...args) => this.changePassword(...args),
      createGoogleAttempt: (...args) => this.createGoogleAttempt(...args),
      claimGoogleAttempt: (...args) => this.claimGoogleAttempt(...args),
      publishGoogleCompletion: (...args) =>
        this.publishGoogleCompletion(...args),
      consumeGoogleCompletion: (...args) =>
        this.consumeGoogleCompletion(...args),
      completeGoogleSignIn: (...args) => this.completeGoogleSignIn(...args),
      completeGoogleLink: (...args) => this.completeGoogleLink(...args),
      unlinkGoogle: (...args) => this.unlinkGoogle(...args),
      deleteGoogleAttempt: (...args) => this.deleteGoogleAttempt(...args),
      touchApiKeyLastUsed: (...args) => this.touchApiKeyLastUsed(...args),
    });
  }
}
