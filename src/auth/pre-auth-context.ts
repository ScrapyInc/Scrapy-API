import type { PreAuthContext } from '../db/service/types.ts';
import { CONTEXT_TTL_MS } from '../http/cookies.ts';
import { digestSessionSecret, generateSessionSecret, isSessionSecret } from './session.ts';

export interface PreAuthContextStore {
  createPreAuthContext(secretDigest: string, expiresAt: Date): Promise<void>;
  findPreAuthContext(secretDigest: string, now: Date): Promise<PreAuthContext | null>;
  findPreAuthContextRecord(secretDigest: string): Promise<PreAuthContext | null>;
  consumePreAuthContext(secretDigest: string, now: Date): Promise<boolean>;
}

export interface CreatedPreAuthContext {
  secret: string;
  createdAt: Date;
  expiresAt: Date;
}

export type PreAuthContextStatus = 'live' | 'expired' | 'missing';

/**
 * A pre-auth context binds unauthenticated credential flows (signup, Google
 * start) to one browser for 30 minutes. Only the digest is persisted.
 */
export class PreAuthContextService {
  private readonly store: PreAuthContextStore;
  private readonly now: () => Date;

  constructor(store: PreAuthContextStore, now: () => Date = () => new Date()) {
    this.store = store;
    this.now = now;
  }

  async create(): Promise<CreatedPreAuthContext> {
    const secret = generateSessionSecret();
    const createdAt = this.now();
    const expiresAt = new Date(createdAt.getTime() + CONTEXT_TTL_MS);
    await this.store.createPreAuthContext(digestSessionSecret(secret), expiresAt);
    return { secret, createdAt, expiresAt };
  }

  async isLive(secret: string | null): Promise<boolean> {
    if (secret === null || !isSessionSecret(secret)) return false;
    const context = await this.store.findPreAuthContext(
      digestSessionSecret(secret),
      this.now()
    );
    return context !== null;
  }

  /**
   * Distinguishes a context that expired (`403`) from one that was already
   * consumed by another request (`409 AUTH_CONTEXT_CHANGED`). The row is kept
   * until cleanup, so a consumed context is absent while an expired one is
   * still present.
   */
  async status(secret: string): Promise<PreAuthContextStatus> {
    if (!isSessionSecret(secret)) return 'missing';
    const context = await this.store.findPreAuthContextRecord(
      digestSessionSecret(secret)
    );
    if (context === null) return 'missing';
    return context.expiresAt > this.now() ? 'live' : 'expired';
  }

  /** A single conditional delete; the signup transaction reuses it under a lock. */
  async consume(secret: string | null): Promise<boolean> {
    if (secret === null || !isSessionSecret(secret)) return false;
    return this.store.consumePreAuthContext(digestSessionSecret(secret), this.now());
  }
}
