import type { FastifyRequest } from 'fastify';

import type { AuthConfig } from '../config.ts';
import { HttpError } from './errors.ts';

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'] as const;
const LOOPBACK_HOST_SET: ReadonlySet<string> = new Set(LOOPBACK_HOSTS);
const VITE_DEV_PORT = '5173';

export function allowedOrigins(appOrigin: string): string[] {
  const origins = new Set([appOrigin]);
  let url: URL;
  try {
    url = new URL(appOrigin);
  } catch {
    return [...origins];
  }
  const loopback =
    url.protocol === 'http:' &&
    LOOPBACK_HOST_SET.has(url.hostname) &&
    url.port === VITE_DEV_PORT;
  if (loopback) {
    for (const host of LOOPBACK_HOSTS) {
      origins.add(`http://${host}:${VITE_DEV_PORT}`);
    }
  }
  return [...origins];
}

export function normalizeOrigin(value: string | undefined): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.origin === value ? url.origin : null;
}

export function isAllowedOrigin(
  origin: string | undefined,
  config: AuthConfig,
): boolean {
  const normalized = normalizeOrigin(origin);
  return (
    normalized !== null && allowedOrigins(config.appOrigin).includes(normalized)
  );
}

export function assertAllowedOrigin(
  request: FastifyRequest,
  config: AuthConfig,
): void {
  if (!isAllowedOrigin(request.headers.origin, config)) {
    throw new HttpError(403, 'FORBIDDEN', 'Origin not allowed');
  }
}
