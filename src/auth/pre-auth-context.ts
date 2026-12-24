import type { PreAuthContext } from '../db/service/types.ts';
import { CONTEXT_TTL_MS } from '../http/cookies.ts';
import {
  digestSessionSecret,
  generateSessionSecret,
  isSessionSecret,
} from './session.ts';

export interface PreAuthContextStore {
  createPreAuthContext(secretDigest: string, expiresAt: Date): Promise<void>;
  findPreAuthContext(
    secretDigest: string,
    now: Date,
  ): Promise<PreAuthContext | null>;
  findPreAuthContextRecord(
    secretDigest: string,
  ): Promise<PreAuthContext | null>;
  consumePreAuthContext(secretDigest: string, now: Date): Promise<boolean>;
}

export interface CreatedPreAuthContext {
  secret: string;
  createdAt: Date;
  expiresAt: Date;
}

export type PreAuthContextStatus = 'live' | 'expired' | 'missing';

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
    await this.store.createPreAuthContext(
      digestSessionSecret(secret),
      expiresAt,
    );
    return { secret, createdAt, expiresAt };
  }

  async isLive(secret: string | null): Promise<boolean> {
    if (secret === null || !isSessionSecret(secret)) return false;
    const context = await this.store.findPreAuthContext(
      digestSessionSecret(secret),
      this.now(),
    );
    return context !== null;
  }

  async status(secret: string): Promise<PreAuthContextStatus> {
    if (!isSessionSecret(secret)) return 'missing';
    const context = await this.store.findPreAuthContextRecord(
      digestSessionSecret(secret),
    );
    if (context === null) return 'missing';
    return context.expiresAt > this.now() ? 'live' : 'expired';
  }

  async consume(secret: string | null): Promise<boolean> {
    if (secret === null || !isSessionSecret(secret)) return false;
    return this.store.consumePreAuthContext(
      digestSessionSecret(secret),
      this.now(),
    );
  }
}
