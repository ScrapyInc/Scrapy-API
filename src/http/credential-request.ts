import type { FastifyReply, FastifyRequest } from 'fastify';

import { HttpError } from './errors.ts';

/** Credential routes are deliberately smaller than the global body limit. */
export const CREDENTIAL_BODY_LIMIT_BYTES = 32 * 1024;

export const CREDENTIAL_ROUTE_OPTIONS = {
  bodyLimit: CREDENTIAL_BODY_LIMIT_BYTES,
} as const;

/**
 * Credential bodies are uncompressed UTF-8 JSON. Anything else is rejected
 * before validation, with the shared error envelope.
 */
export function assertCredentialRequest(request: FastifyRequest): void {
  const encoding = request.headers['content-encoding'];
  if (encoding !== undefined && encoding.toLowerCase() !== 'identity') {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected uncompressed UTF-8 JSON');
  }

  const contentType = request.headers['content-type'];
  const contentLength = request.headers['content-length'];
  const hasBody =
    (contentLength !== undefined && contentLength !== '0') ||
    request.headers['transfer-encoding'] !== undefined;
  if (contentType === undefined) {
    if (hasBody) {
      throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected uncompressed UTF-8 JSON');
    }
    return;
  }

  const [rawMediaType, ...parameters] = contentType.split(';').map((part) => part.trim());
  const mediaType = (rawMediaType ?? '').toLowerCase();
  if (mediaType !== 'application/json') {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected uncompressed UTF-8 JSON');
  }
  for (const parameter of parameters) {
    const [rawName, rawValue] = parameter.split('=');
    if (rawName?.trim().toLowerCase() !== 'charset') continue;
    const charset = rawValue?.trim().replace(/^"|"$/g, '').toLowerCase();
    if (charset !== 'utf-8') {
      throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected uncompressed UTF-8 JSON');
    }
  }
}

export function setNoStore(reply: FastifyReply): void {
  reply.header('cache-control', 'no-store');
}
