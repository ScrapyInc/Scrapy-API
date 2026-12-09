import type { FastifyRequest } from 'fastify';

import type { AuthConfig } from '../config.ts';
import type { UserSession } from '../db/service/types.ts';
import {
  clearCookie,
  CONTEXT_TTL_MS,
  cookieNames,
  isSecureOrigin,
  readCookieSecret,
  serializeCookie,
} from '../http/cookies.ts';

export function sessionCookieName(config: AuthConfig): string {
  return cookieNames(config.appOrigin).session;
}

export function contextCookieName(config: AuthConfig): string {
  return cookieNames(config.appOrigin).context;
}

/** Session `Expires` is the nearest of the idle and absolute deadlines. */
export function sessionCookieExpiry(session: UserSession): Date {
  return new Date(
    Math.min(session.idleExpiresAt.getTime(), session.absoluteExpiresAt.getTime())
  );
}

export function readSessionSecret(request: FastifyRequest, config: AuthConfig): string | null {
  return readCookieSecret(request, sessionCookieName(config));
}

export function readContextSecret(request: FastifyRequest, config: AuthConfig): string | null {
  return readCookieSecret(request, contextCookieName(config));
}

export function sessionCookie(
  config: AuthConfig,
  secret: string,
  session: UserSession
): string {
  return serializeCookie(sessionCookieName(config), secret, {
    secure: isSecureOrigin(config.appOrigin),
    expires: sessionCookieExpiry(session),
  });
}

export function contextCookie(config: AuthConfig, secret: string, createdAt: Date): string {
  return serializeCookie(contextCookieName(config), secret, {
    secure: isSecureOrigin(config.appOrigin),
    expires: new Date(createdAt.getTime() + CONTEXT_TTL_MS),
  });
}

export function clearSessionCookie(config: AuthConfig): string {
  return clearCookie(sessionCookieName(config), isSecureOrigin(config.appOrigin));
}

export function clearContextCookie(config: AuthConfig): string {
  return clearCookie(contextCookieName(config), isSecureOrigin(config.appOrigin));
}
