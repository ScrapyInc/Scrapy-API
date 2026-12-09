import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';

import { HttpError } from '../http/errors.ts';
import { isSessionSecret } from './session.ts';

export const CSRF_HEADER = 'x-csrf-token';
export const CSRF_PROOF_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type CsrfKind = 'session' | 'context';

/**
 * Proof = base64url(HMAC-SHA256(key = raw cookie secret, message =
 * "scrapy-csrf:" + kind)). The key never leaves the cookie.
 */
export function csrfProof(secret: string, kind: CsrfKind): string {
  return createHmac('sha256', secret)
    .update(`scrapy-csrf:${kind}`, 'utf8')
    .digest('base64url');
}

export function verifyCsrfProof(secret: string, kind: CsrfKind, proof: string | null): boolean {
  if (!isSessionSecret(secret)) return false;
  if (proof === null || !CSRF_PROOF_PATTERN.test(proof)) return false;

  const expected = Buffer.from(csrfProof(secret, kind), 'ascii');
  const provided = Buffer.from(proof, 'ascii');
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

export function readCsrfProof(request: FastifyRequest): string | null {
  const header = request.headers[CSRF_HEADER];
  return typeof header === 'string' ? header : null;
}

/** Missing, malformed, and wrong-kind proofs all share one opaque error. */
export function assertCsrfProof(secret: string, kind: CsrfKind, proof: string | null): void {
  if (!verifyCsrfProof(secret, kind, proof)) {
    throw new HttpError(403, 'FORBIDDEN', 'Invalid CSRF proof');
  }
}
