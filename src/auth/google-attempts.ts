import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import type { GoogleIdentity } from './google-oidc.ts';
import { digestSessionSecret, generateSessionSecret, isSessionSecret } from './session.ts';
import type {
  ClaimGoogleAttemptInput,
  ClaimGoogleAttemptOutcome,
  ConsumeGoogleCompletionInput,
  ConsumeGoogleCompletionOutcome,
  CreateGoogleAttemptInput,
  CreateGoogleAttemptOutcome,
  GoogleAttemptBinding,
  GoogleClaimBinding,
  GoogleConsumeBinding,
  PublishGoogleCompletionInput,
  PublishGoogleCompletionOutcome,
} from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';

export const GOOGLE_ATTEMPT_TTL_MS = 5 * 60 * 1000;
export const GOOGLE_COMPLETION_TTL_MS = 60 * 1000;
export const MAX_OUTSTANDING_GOOGLE_ATTEMPTS = 3;

const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export interface GoogleAttemptStore {
  createGoogleAttempt(input: CreateGoogleAttemptInput): Promise<CreateGoogleAttemptOutcome>;
  claimGoogleAttempt(input: ClaimGoogleAttemptInput): Promise<ClaimGoogleAttemptOutcome>;
  publishGoogleCompletion(
    input: PublishGoogleCompletionInput
  ): Promise<PublishGoogleCompletionOutcome>;
  consumeGoogleCompletion(
    input: ConsumeGoogleCompletionInput
  ): Promise<ConsumeGoogleCompletionOutcome>;
  deleteGoogleAttempt(stateDigest: string): Promise<void>;
}

export interface StartedGoogleAttempt {
  state: string;
  stateDigest: string;
  nonce: string;
  codeVerifier: string;
  expiresAt: Date;
}

export type ClaimedGoogleAttemptResult =
  | {
      outcome: 'claimed';
      stateDigest: string;
      nonce: string;
      codeVerifier: string;
      linkRevision: number | null;
      expiresAt: Date;
    }
  | { outcome: 'invalid' }
  | { outcome: 'session_invalid' }
  | { outcome: 'revision_changed' };

function assertFlowKey(flowKey: Buffer): void {
  if (flowKey.length !== 32) {
    throw new Error('GOOGLE_OAUTH_FLOW_KEY must be 32 bytes');
  }
}

function googleDecryptionFailed(): HttpError {
  return new HttpError(
    503,
    'SERVICE_UNAVAILABLE',
    'Google sign-in is temporarily unavailable.'
  );
}

/**
 * Encrypt the PKCE verifier with AES-256-GCM bound to the attempt state digest
 * via AAD so a ciphertext cannot be transplanted across attempt rows.
 */
export function encryptPkceVerifier(
  verifier: string,
  stateDigest: string,
  flowKey: Buffer
): string {
  assertFlowKey(flowKey);
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', flowKey, iv);
  cipher.setAAD(Buffer.from(stateDigest, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(verifier, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64url');
}

export function decryptPkceVerifier(
  encoded: string,
  stateDigest: string,
  flowKey: Buffer
): string {
  assertFlowKey(flowKey);
  try {
    const packed = Buffer.from(encoded, 'base64url');
    if (packed.length <= GCM_IV_BYTES + GCM_TAG_BYTES) {
      throw new Error('Ciphertext too short');
    }
    const iv = packed.subarray(0, GCM_IV_BYTES);
    const tag = packed.subarray(GCM_IV_BYTES, GCM_IV_BYTES + GCM_TAG_BYTES);
    const ciphertext = packed.subarray(GCM_IV_BYTES + GCM_TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', flowKey, iv);
    decipher.setAAD(Buffer.from(stateDigest, 'utf8'));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      'utf8'
    );
    if (!isSessionSecret(plaintext)) {
      throw new Error('Decrypted verifier malformed');
    }
    return plaintext;
  } catch {
    throw googleDecryptionFailed();
  }
}

export class GoogleAttemptService {
  private readonly store: GoogleAttemptStore;
  private readonly flowKey: Buffer;
  private readonly now: () => Date;

  constructor(
    store: GoogleAttemptStore,
    flowKey: Buffer,
    now: () => Date = () => new Date()
  ) {
    assertFlowKey(flowKey);
    this.store = store;
    this.flowKey = flowKey;
    this.now = now;
  }

  async startAttempt(binding: GoogleAttemptBinding): Promise<StartedGoogleAttempt> {
    const state = generateSessionSecret();
    const nonce = generateSessionSecret();
    const codeVerifier = generateSessionSecret();
    const stateDigest = digestSessionSecret(state);
    const encryptedVerifier = encryptPkceVerifier(codeVerifier, stateDigest, this.flowKey);
    const now = this.now();
    const expiresAt = new Date(now.getTime() + GOOGLE_ATTEMPT_TTL_MS);

    const created = await this.store.createGoogleAttempt({
      binding,
      stateDigest,
      nonce,
      encryptedVerifier,
      now,
      expiresAt,
    });

    if (created.outcome === 'limit_exceeded') {
      throw new HttpError(
        429,
        'GOOGLE_ATTEMPT_LIMIT',
        'Too many Google sign-in attempts. Try again shortly.'
      );
    }
    if (created.outcome === 'context_invalid') {
      throw new HttpError(403, 'FORBIDDEN', 'Browser context expired');
    }
    if (created.outcome === 'session_invalid') {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    if (created.outcome === 'revision_changed') {
      throw new HttpError(400, 'GOOGLE_FLOW_INVALID', 'Google sign-in expired or changed.');
    }

    return {
      state,
      stateDigest,
      nonce,
      codeVerifier,
      expiresAt: created.expiresAt,
    };
  }

  async claimAttempt(
    state: string,
    binding: GoogleClaimBinding
  ): Promise<ClaimedGoogleAttemptResult> {
    if (!isSessionSecret(state)) {
      return { outcome: 'invalid' };
    }
    const stateDigest = digestSessionSecret(state);
    const claimed = await this.store.claimGoogleAttempt({
      stateDigest,
      binding,
      now: this.now(),
    });
    if (claimed.outcome !== 'claimed') {
      return claimed;
    }

    const codeVerifier = decryptPkceVerifier(
      claimed.encryptedVerifier,
      stateDigest,
      this.flowKey
    );
    return {
      outcome: 'claimed',
      stateDigest,
      nonce: claimed.nonce,
      codeVerifier,
      linkRevision: claimed.linkRevision,
      expiresAt: claimed.expiresAt,
    };
  }

  async publishCompletion(params: {
    stateDigest: string;
    identity: GoogleIdentity;
    observeLink: boolean;
  }): Promise<{ completionId: string; expiresAt: Date } | null> {
    const completionId = generateSessionSecret();
    const now = this.now();
    const completionExpiresAt = new Date(now.getTime() + GOOGLE_COMPLETION_TTL_MS);
    const published = await this.store.publishGoogleCompletion({
      stateDigest: params.stateDigest,
      completionDigest: digestSessionSecret(completionId),
      identity: params.identity,
      observeLink: params.observeLink,
      now,
      completionExpiresAt,
    });
    if (published.outcome !== 'published') {
      return null;
    }
    return { completionId, expiresAt: published.expiresAt };
  }

  async consumeCompletion(
    completionId: string,
    binding: GoogleConsumeBinding
  ): Promise<ConsumeGoogleCompletionOutcome> {
    if (!isSessionSecret(completionId)) {
      return { outcome: 'invalid' };
    }
    return this.store.consumeGoogleCompletion({
      completionDigest: digestSessionSecret(completionId),
      binding,
      now: this.now(),
    });
  }

  async abandonAttempt(stateDigest: string): Promise<void> {
    await this.store.deleteGoogleAttempt(stateDigest);
  }
}
