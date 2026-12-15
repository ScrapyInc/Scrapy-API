import { randomUUID } from 'node:crypto';

import type { AppConfig } from '../config.ts';

export const TURNSTILE_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const TURNSTILE_TIMEOUT_MS = 5_000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type TurnstileConfig = Pick<AppConfig, 'logEnv' | 'auth' | 'playground'>;

export interface TurnstileVerificationInput {
  token: string;
  remoteIp: string;
  /** Server-generated UUID; a fresh UUID is generated when omitted or invalid. */
  idempotencyKey?: string;
}

export type TurnstileRejectionReason = 'challenge_failed' | 'hostname_mismatch';

export type TurnstileUnavailableReason =
  | 'not_configured'
  | 'timeout'
  | 'network'
  | 'provider_error'
  | 'unusable_response';

export type TurnstileVerificationResult =
  | { status: 'verified' }
  | { status: 'rejected'; reason: TurnstileRejectionReason }
  | { status: 'unavailable'; reason: TurnstileUnavailableReason };

export interface TurnstileVerifier {
  verify(input: TurnstileVerificationInput): Promise<TurnstileVerificationResult>;
}

export interface TurnstileVerifierOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  generateIdempotencyKey?: () => string;
}

interface SiteverifyPayload {
  secret: string;
  response: string;
  remoteip: string;
  idempotency_key: string;
}

type SiteverifyAttempt =
  | { kind: 'http_error' }
  | { kind: 'unusable' }
  | { kind: 'body'; body: unknown };

async function requestSiteverify(
  send: typeof fetch,
  payload: SiteverifyPayload,
  signal: AbortSignal,
): Promise<SiteverifyAttempt> {
  const response = await send(TURNSTILE_SITEVERIFY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'http_error' };
  }
  try {
    const body: unknown = await response.json();
    return { kind: 'body', body };
  } catch (error) {
    // A body read rejected by our own deadline is a timeout, not malformed JSON.
    if (signal.aborted) throw error;
    return { kind: 'unusable' };
  }
}

function readProductionHostname(appOrigin: string): string {
  let url: URL;
  try {
    url = new URL(appOrigin);
  } catch {
    throw new Error('Invalid Turnstile configuration');
  }
  if (url.hostname === '') throw new Error('Invalid Turnstile configuration');
  return url.hostname.toLowerCase();
}

function interpretSiteverifyBody(
  body: unknown,
  expectedHostname: string | undefined,
): TurnstileVerificationResult {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { status: 'unavailable', reason: 'unusable_response' };
  }
  const record = body as Record<string, unknown>;
  if (typeof record.success !== 'boolean') {
    return { status: 'unavailable', reason: 'unusable_response' };
  }
  if (record.hostname !== undefined && typeof record.hostname !== 'string') {
    return { status: 'unavailable', reason: 'unusable_response' };
  }
  if (!record.success) {
    return { status: 'rejected', reason: 'challenge_failed' };
  }
  if (
    expectedHostname !== undefined &&
    typeof record.hostname === 'string' &&
    record.hostname.toLowerCase() !== expectedHostname
  ) {
    return { status: 'rejected', reason: 'hostname_mismatch' };
  }
  return { status: 'verified' };
}

/**
 * Creates a fail-closed Cloudflare Turnstile verifier. The server-side secret,
 * client IP, and token are sent only in the Siteverify POST body; results never
 * echo provider responses or request credentials, so callers can log them safely.
 */
export function createTurnstileVerifier(
  config: TurnstileConfig,
  options: TurnstileVerifierOptions = {},
): TurnstileVerifier {
  const secretKey = config.playground.turnstileSecretKey?.trim() ?? '';
  const production = config.logEnv === 'production';
  const expectedHostname = production ? readProductionHostname(config.auth.appOrigin) : undefined;
  const send = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? TURNSTILE_TIMEOUT_MS;
  const generateIdempotencyKey = options.generateIdempotencyKey ?? randomUUID;

  return {
    async verify(input: TurnstileVerificationInput): Promise<TurnstileVerificationResult> {
      if (secretKey === '') return { status: 'unavailable', reason: 'not_configured' };
      const candidateKey = input.idempotencyKey;
      const idempotencyKey =
        candidateKey !== undefined && UUID_PATTERN.test(candidateKey)
          ? candidateKey
          : generateIdempotencyKey();
      const payload: SiteverifyPayload = {
        secret: secretKey,
        response: input.token,
        remoteip: input.remoteIp,
        idempotency_key: idempotencyKey,
      };

      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ kind: 'timeout' });
        }, timeoutMs);
      });
      const attempt = requestSiteverify(send, payload, controller.signal).then(
        (value) => ({ kind: 'attempt' as const, value }),
        () => ({ kind: 'failure' as const }),
      );
      try {
        const outcome = await Promise.race([attempt, timeout]);
        if (outcome.kind === 'timeout') return { status: 'unavailable', reason: 'timeout' };
        if (outcome.kind === 'failure') {
          return {
            status: 'unavailable',
            reason: controller.signal.aborted ? 'timeout' : 'network',
          };
        }
        if (outcome.value.kind === 'http_error') {
          return { status: 'unavailable', reason: 'provider_error' };
        }
        if (outcome.value.kind === 'unusable') {
          return { status: 'unavailable', reason: 'unusable_response' };
        }
        return interpretSiteverifyBody(outcome.value.body, expectedHostname);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}
