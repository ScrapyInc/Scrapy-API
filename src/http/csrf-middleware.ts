import type { FastifyRequest } from 'fastify';

import { assertCsrfProof, readCsrfProof } from '../auth/csrf.ts';
import { readSessionSecret } from '../auth/session-http.ts';
import type { AuthConfig } from '../config.ts';
import { assertCredentialRequest } from './credential-request.ts';
import { HttpError } from './errors.ts';
import { assertAllowedOrigin } from './request-origin.ts';
import { assertSessionId } from './session-middleware.ts';

export interface CsrfGuard {
  origin: (request: FastifyRequest) => void;
  sessionProof: (request: FastifyRequest) => void;
  contextProof: (request: FastifyRequest, contextSecret: string) => void;
  sessionMutation: (request: FastifyRequest) => void;
}

export function createCsrfGuard(config: AuthConfig): CsrfGuard {
  function origin(request: FastifyRequest): void {
    assertAllowedOrigin(request, config);
  }

  function sessionProof(request: FastifyRequest): void {
    const secret = readSessionSecret(request, config);
    if (secret === null) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    assertCsrfProof(secret, 'session', readCsrfProof(request));
  }

  function contextProof(request: FastifyRequest, contextSecret: string): void {
    assertCsrfProof(contextSecret, 'context', readCsrfProof(request));
  }

  function sessionMutation(request: FastifyRequest): void {
    origin(request);
    sessionProof(request);
    assertCredentialRequest(request);
    assertSessionId(request);
  }

  return { origin, sessionProof, contextProof, sessionMutation };
}
