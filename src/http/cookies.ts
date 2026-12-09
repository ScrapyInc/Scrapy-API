import type { FastifyRequest } from 'fastify';

/** 32 random bytes encoded as base64url. */
export const COOKIE_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const CONTEXT_TTL_MS = 30 * 60 * 1000;

const COOKIE_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_VALUE_PATTERN = /^[A-Za-z0-9._~-]+$/;

export interface CookieNames {
  session: string;
  context: string;
}

export class CookieParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CookieParseError';
  }
}

export function isSecureOrigin(appOrigin: string): boolean {
  return appOrigin.startsWith('https://');
}

/** `__Host-` names require HTTPS; local development uses plain names. */
export function cookieNames(appOrigin: string): CookieNames {
  if (isSecureOrigin(appOrigin)) {
    return { session: '__Host-scrapy-session', context: '__Host-scrapy-context' };
  }
  return { session: 'scrapy-session-local', context: 'scrapy-context-local' };
}

/**
 * Strict RFC 6265 cookie parsing. Duplicate names and malformed values are
 * rejected rather than concatenated or ignored silently.
 */
export function parseCookieHeader(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;

  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;

    const separator = trimmed.indexOf('=');
    if (separator <= 0) {
      throw new CookieParseError('Malformed cookie');
    }

    const name = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim();
    if (!COOKIE_NAME_PATTERN.test(name) || !COOKIE_VALUE_PATTERN.test(value)) {
      throw new CookieParseError('Malformed cookie');
    }
    if (cookies.has(name)) {
      throw new CookieParseError('Duplicate cookie');
    }
    cookies.set(name, value);
  }

  return cookies;
}

/** Returns the secret only when it is a single, well-formed 43-character value. */
export function readCookieSecret(request: FastifyRequest, name: string): string | null {
  let cookies: Map<string, string>;
  try {
    cookies = parseCookieHeader(request.headers.cookie);
  } catch {
    return null;
  }
  const value = cookies.get(name);
  return value !== undefined && COOKIE_SECRET_PATTERN.test(value) ? value : null;
}

export interface SerializeCookieOptions {
  secure: boolean;
  expires?: Date;
}

export function serializeCookie(
  name: string,
  value: string,
  options: SerializeCookieOptions
): string {
  if (!COOKIE_NAME_PATTERN.test(name) || (value !== '' && !COOKIE_SECRET_PATTERN.test(value))) {
    throw new CookieParseError('Malformed cookie');
  }
  const parts = [`${name}=${value}`, 'Path=/'];
  if (options.expires) parts.push(`Expires=${options.expires.toUTCString()}`);
  parts.push('HttpOnly', 'SameSite=Lax');
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

/** Clear with the same attributes and an expiry in the past. */
export function clearCookie(name: string, secure: boolean): string {
  return serializeCookie(name, '', {
    secure,
    expires: new Date(0),
  });
}
