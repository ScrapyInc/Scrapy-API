import type { GoogleIdentity } from '../../auth/google-oidc.ts';

export interface User {
  id: string;
  email: string;
  tierId: string;
  passwordHash: string | null;
  securityVersion: number;
  googleLinkRevision: number;
  fullName: string | null;
  avatarUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ApiKey {
  id: string;
  userId: string;
  keyId: string;
  keyType: 'live' | 'test';
  keyLast4: string;
  keyHash: string;
  isActive: boolean;
  revokedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
  label: string | null;
  description: string | null;
  allowedIps: string[] | null;
  allowedOrigins: string[] | null;
  restrictionMode: 'none' | 'ip' | 'origin' | 'both';
  lastUsedAt: Date | null;
}

/** Optional user-entered key metadata. Values are already trimmed; blank is null. */
export interface ApiKeyMetadata {
  label: string | null;
  description: string | null;
}

/** Partial metadata update; omitted properties preserve stored values. */
export interface ApiKeyMetadataPatch {
  label?: string | null;
  description?: string | null;
}

export type UpdateOwnedApiKeyMetadataResult =
  | { outcome: 'updated'; key: ApiKey }
  | { outcome: 'not_found' };

/** Material for a newly issued key. The plaintext never enters the store. */
export interface IssuedApiKeyMaterial {
  keyId: string;
  keyLast4: string;
  keyHash: string;
}

export interface RotateOwnedApiKeyOptions {
  now: Date;
  expiresAt?: Date | null;
}

export type RotateOwnedApiKeyResult =
  | { outcome: 'rotated'; key: ApiKey }
  | { outcome: 'expiry_required' }
  | { outcome: 'not_found' };

export interface Tier {
  id: string;
  name: string;
  dailySearchCap: number | null;
  monthlySearchCap: number | null;
  creditPerSearch: number;
  creditPerBatchQuery: number;
  monthlyPriceCents: number;
  createdAt: Date;
}

export interface CreditBalance {
  userId: string;
  balance: number;
  updatedAt: Date;
}

export type CreditTransactionReason = 'topup' | 'x402_topup' | 'mock_topup' | 'api_call';

export interface CreditTransaction {
  id: string;
  userId: string;
  amount: number;
  amountCents: number | null;
  reason: CreditTransactionReason;
  referenceId: string | null;
  apiKeyId: string | null;
  createdAt: Date;
}

export interface BillingPeriodTotals {
  /** Positive magnitude of credits deducted by `api_call` rows. */
  creditsUsed: number;
  /** Sum of recorded cents on purchase rows; unpriced purchases add nothing. */
  moneySpentCents: number;
  hasUnpricedPurchases: boolean;
}

export interface BillingKeyUsage extends Pick<
  ApiKey,
  'id' | 'keyId' | 'label' | 'keyType' | 'isActive' | 'revokedAt' | 'createdAt' | 'lastUsedAt'
> {
  callsCount: number;
  creditsUsed: number;
}

export interface BillingTransactionPage {
  /** Exact number of window rows, even when the requested offset has no rows. */
  total: number;
  /** One page of window rows ordered by `created_at DESC, id DESC`. */
  transactions: CreditTransaction[];
}

export interface CreditMutationResult {
  transaction: CreditTransaction;
  previousBalance: number;
  newBalance: number;
}

export interface CreditDeductionResult {
  newBalance: number;
  duplicate: boolean;
}

export type SignInMethod = 'password' | 'google';

export type SessionRevocationReason =
  | 'sign_out'
  | 'sign_out_all'
  | 'password_change'
  | 'google_unlink';

export interface UserSession {
  id: string;
  userId: string;
  securityVersion: number;
  signInMethod: SignInMethod;
  createdAt: Date;
  lastActivityAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  revokedAt: Date | null;
  revocationReason: string | null;
  deviceLabel: string | null;
}

export interface ResolvedSession {
  session: UserSession;
  user: User;
}

export interface NewSession {
  userId: string;
  secretDigest: string;
  securityVersion: number;
  signInMethod: SignInMethod;
  deviceLabel: string | null;
  createdAt: Date;
  lastActivityAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

export type SessionRevokeResult = 'revoked' | 'already_revoked' | 'not_found';

export interface PreAuthContext {
  secretDigest: string;
  expiresAt: Date;
}

export interface SignupPasswordInput {
  email: string;
  passwordHash: string;
  fullName: string | null;
  contextDigest: string | null;
  secretDigest: string;
  deviceLabel: string | null;
  now: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

export type SignupOutcome =
  | { outcome: 'created'; user: User; session: UserSession }
  | { outcome: 'email_conflict' }
  | { outcome: 'context_changed' };

export interface SignInPasswordInput {
  email: string;
  passwordHash: string;
  securityVersion: number;
  contextDigest: string | null;
  secretDigest: string;
  deviceLabel: string | null;
  now: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

export type SignInOutcome =
  | { outcome: 'signed_in'; user: User; session: UserSession }
  | { outcome: 'context_changed' }
  | { outcome: 'credentials_changed' };

export interface AddPasswordInput {
  userId: string;
  sessionId: string;
  securityVersion: number;
  passwordHash: string;
  now: Date;
}

export type AddPasswordOutcome =
  | { outcome: 'added' }
  | { outcome: 'password_already_set' }
  | { outcome: 'session_changed' };

export interface ChangePasswordInput {
  userId: string;
  sessionId: string;
  securityVersion: number;
  observedPasswordHash: string;
  passwordHash: string;
  secretDigest: string;
  deviceLabel: string | null;
  now: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

export type ChangePasswordOutcome =
  | { outcome: 'changed'; session: UserSession }
  | { outcome: 'password_changed' }
  | { outcome: 'session_changed' };

export interface GoogleObservedLink {
  userId: string;
  revision: number;
}

export interface GoogleCompletionProof {
  identity: GoogleIdentity;
  observedLink: GoogleObservedLink | null;
}

export type GoogleAttemptBinding =
  | { kind: 'sign_in'; contextDigest: string }
  | {
      kind: 'link';
      sessionId: string;
      userId: string;
      securityVersion: number;
      linkRevision: number;
    };

export interface CreateGoogleAttemptInput {
  binding: GoogleAttemptBinding;
  stateDigest: string;
  nonce: string;
  encryptedVerifier: string;
  now: Date;
  expiresAt: Date;
}

export type CreateGoogleAttemptOutcome =
  | { outcome: 'created'; expiresAt: Date }
  | { outcome: 'limit_exceeded' }
  | { outcome: 'context_invalid' }
  | { outcome: 'session_invalid' }
  | { outcome: 'revision_changed' };

export type GoogleClaimBinding =
  | { kind: 'sign_in'; contextDigest: string }
  | { kind: 'link'; sessionId: string; userId: string };

export interface ClaimGoogleAttemptInput {
  stateDigest: string;
  binding: GoogleClaimBinding;
  now: Date;
}

export type ClaimGoogleAttemptOutcome =
  | {
      outcome: 'claimed';
      nonce: string;
      encryptedVerifier: string;
      linkRevision: number | null;
      expiresAt: Date;
    }
  | { outcome: 'invalid' }
  | { outcome: 'session_invalid' }
  | { outcome: 'revision_changed' };

export interface PublishGoogleCompletionInput {
  stateDigest: string;
  completionDigest: string;
  identity: GoogleIdentity;
  observeLink: boolean;
  now: Date;
  completionExpiresAt: Date;
}

export type PublishGoogleCompletionOutcome =
  | { outcome: 'published'; expiresAt: Date }
  | { outcome: 'invalid' };

export type GoogleConsumeBinding =
  | { kind: 'sign_in'; contextDigest: string }
  | {
      kind: 'link';
      sessionId: string;
      userId: string;
      securityVersion: number;
      linkRevision: number;
    };

export interface ConsumeGoogleCompletionInput {
  completionDigest: string;
  binding: GoogleConsumeBinding;
  now: Date;
}

export type ConsumeGoogleCompletionOutcome =
  | { outcome: 'consumed'; proof: GoogleCompletionProof }
  | { outcome: 'invalid' }
  | { outcome: 'session_invalid' }
  | { outcome: 'revision_changed' };

export interface CompleteGoogleSignInInput {
  completionDigest: string;
  contextDigest: string;
  secretDigest: string;
  deviceLabel: string | null;
  now: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

export type CompleteGoogleSignInOutcome =
  | { outcome: 'signed_in' | 'signed_up'; user: User; session: UserSession }
  | { outcome: 'context_expired' }
  | { outcome: 'flow_invalid' }
  | { outcome: 'email_required' }
  | { outcome: 'email_in_use' };

export interface CompleteGoogleLinkInput {
  completionDigest: string;
  sessionId: string;
  userId: string;
  securityVersion: number;
  now: Date;
}

export type CompleteGoogleLinkOutcome =
  | { outcome: 'linked' }
  | { outcome: 'session_invalid' }
  | { outcome: 'flow_invalid' }
  | { outcome: 'link_conflict' };

export interface UnlinkGoogleInput {
  userId: string;
  sessionId: string;
  securityVersion: number;
  now: Date;
}

export type UnlinkGoogleOutcome =
  | { outcome: 'unlinked' }
  | { outcome: 'session_invalid' }
  | { outcome: 'password_required' };

/** Local simulator outcome; no wallet or chain is involved in Stage 4. */
export type MockPaymentOutcome = 'approved' | 'declined' | 'failed';

export interface MockPaymentRequest {
  userId: string;
  referenceId: string;
  packId: string;
  credits: number;
  amountCents: number;
  outcome: MockPaymentOutcome;
}

export interface MockPaymentResult {
  outcome: MockPaymentOutcome;
  referenceId: string;
  packId: string;
  creditsAdded: number;
  previousBalance: number;
  newBalance: number;
}

export interface ServiceReader {
  findUserById(id: string): Promise<User | null>;
  findUserByEmail(email: string): Promise<User | null>;
  findApiKeyByKeyId(keyId: string): Promise<ApiKey | null>;
  findApiKeysByUserId(userId: string): Promise<ApiKey[]>;
  findAllTiers(): Promise<Tier[]>;
  findTierById(id: string): Promise<Tier | null>;
  findCreditBalanceByUserId(userId: string): Promise<CreditBalance | null>;
  getCreditBalance(userId: string): Promise<CreditBalance | null>;
  createCreditBalance(userId: string): Promise<CreditBalance>;
  addCreditTransaction(
    userId: string,
    amount: number,
    reason: CreditTransactionReason,
    referenceId: string | null,
    amountCents?: number | null
  ): Promise<CreditTransaction>;
  findCreditTransactionsByUserId(userId: string, limit: number): Promise<CreditTransaction[]>;
  findCreditTransactionsByUser(
    userId: string,
    limit: number,
    offset: number
  ): Promise<CreditTransaction[]>;
  /** Totals for one user's ledger rows with `start <= created_at < end`. */
  summarizeBillingPeriod(userId: string, start: Date, end: Date): Promise<BillingPeriodTotals>;
  /** All of the user's keys with attributed usage for `start <= created_at < end`. */
  readBillingKeyUsage(userId: string, start: Date, end: Date): Promise<BillingKeyUsage[]>;
  /**
   * One user's ledger page plus its exact total count for `start <= created_at < end`.
   * Both numbers come from one database snapshot.
   */
  readBillingTransactionPage(
    userId: string,
    start: Date,
    end: Date,
    limit: number,
    offset: number
  ): Promise<BillingTransactionPage>;
  findSessionBySecretDigest(secretDigest: string, now: Date): Promise<ResolvedSession | null>;
  findSessionByIdForUser(id: string, userId: string): Promise<UserSession | null>;
  findLiveSessionsByUserId(userId: string, now: Date): Promise<UserSession[]>;
}

export interface ServiceStore {
  withSnapshot<T>(fn: (reader: ServiceReader) => Promise<T>): Promise<T>;
  createUser(email: string, passwordHash: string | null): Promise<User>;
  createApiKey(
    userId: string,
    keyId: string,
    keyType: 'live' | 'test',
    keyLast4: string,
    keyHash: string,
    expiresAt: Date | null,
    metadata?: ApiKeyMetadata
  ): Promise<ApiKey>;
  revokeApiKey(keyId: string): Promise<void>;
  revokeOwnedApiKey(userId: string, id: string): Promise<'revoked' | 'not_found'>;
  updateOwnedApiKeyMetadata(
    userId: string,
    id: string,
    patch: ApiKeyMetadataPatch
  ): Promise<UpdateOwnedApiKeyMetadataResult>;
  rotateOwnedApiKey(
    userId: string,
    id: string,
    options: RotateOwnedApiKeyOptions,
    issue: (keyType: 'live' | 'test') => IssuedApiKeyMaterial
  ): Promise<RotateOwnedApiKeyResult>;
  createCreditTransaction(
    userId: string,
    amount: number,
    reason: CreditTransactionReason,
    referenceId: string | null,
    amountCents?: number | null
  ): Promise<CreditTransaction>;
  updateCreditBalance(userId: string, amount: number): Promise<CreditBalance>;
  applyCreditTransaction(
    userId: string,
    amount: number,
    reason: CreditTransactionReason,
    referenceId: string | null,
    amountCents?: number | null
  ): Promise<CreditMutationResult>;
  deductCreditsWithLedger(
    userId: string,
    amount: number,
    referenceId: string,
    apiKeyId: string | null
  ): Promise<CreditDeductionResult>;
  applyMockPayment(request: MockPaymentRequest): Promise<MockPaymentResult>;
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
  createPreAuthContext(secretDigest: string, expiresAt: Date): Promise<void>;
  findPreAuthContext(secretDigest: string, now: Date): Promise<PreAuthContext | null>;
  findPreAuthContextRecord(secretDigest: string): Promise<PreAuthContext | null>;
  consumePreAuthContext(secretDigest: string, now: Date): Promise<boolean>;
  hasGoogleIdentity(userId: string): Promise<boolean>;
  signupWithPassword(input: SignupPasswordInput): Promise<SignupOutcome>;
  findUserByEmail(email: string): Promise<User | null>;
  signinWithPassword(input: SignInPasswordInput): Promise<SignInOutcome>;
  addPassword(input: AddPasswordInput): Promise<AddPasswordOutcome>;
  changePassword(input: ChangePasswordInput): Promise<ChangePasswordOutcome>;
  createGoogleAttempt(input: CreateGoogleAttemptInput): Promise<CreateGoogleAttemptOutcome>;
  claimGoogleAttempt(input: ClaimGoogleAttemptInput): Promise<ClaimGoogleAttemptOutcome>;
  publishGoogleCompletion(
    input: PublishGoogleCompletionInput
  ): Promise<PublishGoogleCompletionOutcome>;
  consumeGoogleCompletion(
    input: ConsumeGoogleCompletionInput
  ): Promise<ConsumeGoogleCompletionOutcome>;
  completeGoogleSignIn(input: CompleteGoogleSignInInput): Promise<CompleteGoogleSignInOutcome>;
  completeGoogleLink(input: CompleteGoogleLinkInput): Promise<CompleteGoogleLinkOutcome>;
  unlinkGoogle(input: UnlinkGoogleInput): Promise<UnlinkGoogleOutcome>;
  deleteGoogleAttempt(stateDigest: string): Promise<void>;
  touchApiKeyLastUsed(id: string, now: Date, spacerMs: number): Promise<void>;
}

export type PaddleEnvironment = 'sandbox' | 'live';
export type PaddleProviderStatus = 'active' | 'past_due' | 'canceled' | 'paused' | 'trialing';

export interface UserSubscription {
  userId: string;
  tierId: string;
  environment: PaddleEnvironment | null;
  customerId: string | null;
  subscriptionId: string | null;
  providerStatus: PaddleProviderStatus | null;
  paymentId: string | null;
  paidTierId: string | null;
  paidFrom: Date | null;
  paidThrough: Date | null;
  accessUntil: Date | null;
  cancellationAt: Date | null;
  renewalFailureId: string | null;
  renewalFailedAt: Date | null;
  reconcileAt: Date | null;
  projectionVersion: number;
  updatedAt: Date;
}

export interface PaddleCheckoutIntent {
  id: string;
  userId: string;
  environment: PaddleEnvironment;
  priceId: string;
  customerId: string | null;
  transactionId: string | null;
  providerReference: string;
  createAttemptedAt: Date | null;
  confirmationPending: boolean;
  reconcileAt: Date | null;
  closedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type PaddleUpgradeStatus = 'quoted' | 'confirming' | 'declined' | 'failed' | 'completed';

export interface PaddleUpgrade {
  userId: string;
  id: string;
  environment: PaddleEnvironment;
  customerId: string;
  subscriptionId: string;
  fromPriceId: string;
  toPriceId: string;
  periodStart: Date;
  periodEnd: Date;
  dueNowCents: number;
  nextTotalCents: number;
  recurringTotalCents: number;
  expiresAt: Date;
  status: PaddleUpgradeStatus;
  createdAt: Date;
  updatedAt: Date;
}

export type PaddleDowngradeStatus = 'confirming' | 'scheduled' | 'failed' | 'closed';

export interface PaddleDowngrade {
  userId: string;
  id: string;
  environment: PaddleEnvironment;
  customerId: string;
  subscriptionId: string;
  targetPriceId: string;
  effectiveAt: Date;
  requestedAt: Date;
  status: PaddleDowngradeStatus;
  updatedAt: Date;
}

export interface PaddleEventInboxRow {
  environment: PaddleEnvironment;
  eventId: string;
  eventType: string;
  occurredAt: Date;
  payload: Record<string, unknown>;
  receivedAt: Date;
  availableAt: Date;
  attempts: number;
  leaseToken: string | null;
  leaseUntil: Date | null;
  processedAt: Date | null;
}
