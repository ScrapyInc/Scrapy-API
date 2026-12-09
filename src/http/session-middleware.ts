import type { FastifyReply, FastifyRequest } from 'fastify';

import { clearSessionCookie, readSessionSecret, sessionCookieName } from '../auth/session-http.ts';
import type { AuthConfig } from '../config.ts';
import type { ResolvedSession, User, UserSession } from '../db/service/types.ts';
import { HttpError } from './errors.ts';
import { appendSetCookie } from './set-cookie.ts';

export interface RequestAuth {
  user: User;
  session: UserSession;
}

export interface SessionResolver {
  resolve(secret: string): Promise<ResolvedSession | null>;
}

export interface SessionGuard {
  /** Resolves a valid cookie or leaves `request.auth` null; never throws 401. */
  optional: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  /** Resolves a valid cookie or rejects with 401, clearing a stale cookie. */
  required: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: RequestAuth | null;
  }
}

/** True when the request carried a cookie with this exact name, valid or not. */
export function hasRequestCookie(request: FastifyRequest, name: string): boolean {
  const header = request.headers.cookie;
  if (typeof header !== 'string') return false;
  return header.split(';').some((part) => {
    const trimmed = part.trim();
    const separator = trimmed.indexOf('=');
    return separator > 0 && trimmed.slice(0, separator).trim() === name;
  });
}

/**
 * Session resolution for console routes. Bearer tokens are never consulted:
 * only the session cookie can populate `request.auth`.
 */
export function createSessionGuard(deps: {
  resolver: SessionResolver;
  config: AuthConfig;
}): SessionGuard {
  async function resolve(
    request: FastifyRequest,
    reply: FastifyReply,
    required: boolean
  ): Promise<void> {
    const secret = readSessionSecret(request, deps.config);
    const resolved = secret === null ? null : await deps.resolver.resolve(secret);

    if (resolved) {
      request.auth = { user: resolved.user, session: resolved.session };
      return;
    }

    if (hasRequestCookie(request, sessionCookieName(deps.config))) {
      appendSetCookie(reply, clearSessionCookie(deps.config));
    }
    if (required) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    request.auth = null;
  }

  return {
    optional: (request, reply) => resolve(request, reply, false),
    required: (request, reply) => resolve(request, reply, true),
  };
}

/**
 * `X-Session-Id` is binding, not identification: when present it must match
 * the resolved session. A missing header is fine.
 */
export function assertSessionId(request: FastifyRequest): void {
  const expected = request.headers['x-session-id'];
  if (expected === undefined) return;

  const current = request.auth?.session.id;
  if (typeof expected !== 'string' || current === undefined || expected !== current) {
    throw new HttpError(401, 'UNAUTHORIZED', 'Session changed');
  }
}

/** Handlers behind the required guard can unwrap the resolved session. */
export function requireRequestAuth(request: FastifyRequest): RequestAuth {
  if (request.auth === null) {
    throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  return request.auth;
}
