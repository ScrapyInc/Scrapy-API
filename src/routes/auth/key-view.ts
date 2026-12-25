import { z } from 'zod';

import type { ApiKey, ServiceStore } from '../../db/service/types.ts';
import type { CsrfGuard } from '../../http/csrf-middleware.ts';
import { HttpError } from '../../http/errors.ts';
import type { SessionGuard } from '../../http/session-middleware.ts';

export interface KeyRouteDeps {
  store: ServiceStore;
  now: () => Date;
  guard: SessionGuard;
  csrf: CsrfGuard;
}

export interface PublicApiKey {
  id: string;
  key_id: string;
  key_type: 'live' | 'test';
  key_last4: string;
  is_active: boolean;
  revoked_at: string | null;
  expires_at: string | null;
  created_at: string;
  label: string | null;
  description: string | null;
  last_used_at: string | null;
}

export function toPublicKey(key: ApiKey): PublicApiKey {
  let revokedAt: string | null = null;
  if (key.revokedAt !== null) revokedAt = key.revokedAt.toISOString();
  let expiresAt: string | null = null;
  if (key.expiresAt !== null) expiresAt = key.expiresAt.toISOString();
  let lastUsedAt: string | null = null;
  if (key.lastUsedAt !== null) lastUsedAt = key.lastUsedAt.toISOString();
  return {
    id: key.id,
    key_id: key.keyId,
    key_type: key.keyType,
    key_last4: key.keyLast4,
    is_active: key.isActive,
    revoked_at: revokedAt,
    expires_at: expiresAt,
    created_at: key.createdAt.toISOString(),
    label: key.label,
    description: key.description,
    last_used_at: lastUsedAt,
  };
}

export function keyNotFound(): HttpError {
  return new HttpError(404, 'KEY_NOT_FOUND', 'API key not found');
}

const KeyParamsSchema = z.looseObject({ id: z.string().optional() });

export function readKeyRecordId(params: unknown): string {
  const parsed = KeyParamsSchema.safeParse(params);
  return parsed.success ? (parsed.data.id ?? '') : '';
}
