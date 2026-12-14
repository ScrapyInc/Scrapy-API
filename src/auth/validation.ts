import type { ApiKeyMetadataPatch } from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';

const EMAIL_PATTERN =
  /^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+.-]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;
const EMAIL_MAX = 254;
const FULL_NAME_MAX = 120;
const PASSWORD_MIN = 10;
const PASSWORD_MAX = 128;

export interface SignupInput {
  email: string;
  password: string;
  fullName: string | null;
}

function invalid(path: string, message: string): HttpError {
  return new HttpError(400, 'VALIDATION_ERROR', message, [{ path }]);
}

/** Trim + lowercase + a pragmatic `.email()` equivalent. */
export function tryParseEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length === 0 || email.length > EMAIL_MAX || !EMAIL_PATTERN.test(email)) {
    return null;
  }
  return email;
}

export function parseEmail(value: unknown): string {
  const email = tryParseEmail(value);
  if (email === null) {
    throw invalid('email', 'Invalid email');
  }
  return email;
}

/** Length is checked on the exact string; bytes are hashed without trimming. */
export function parsePassword(
  value: unknown,
  min: number = PASSWORD_MIN,
  max: number = PASSWORD_MAX,
  path: string = 'password'
): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw invalid(path, `Password must be ${min} to ${max} characters`);
  }
  return value;
}

export function parseFullName(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid('fullName', 'Invalid full name');
  const fullName = value.trim();
  if (fullName.length < 1 || fullName.length > FULL_NAME_MAX || /[<>]/.test(fullName)) {
    throw invalid('fullName', 'Invalid full name');
  }
  return fullName;
}

const KEY_LABEL_MAX = 80;
const KEY_DESCRIPTION_MAX = 500;
const KEY_EXPIRY_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;

export function parseKeyExpiresAt(value: unknown, now: Date): Date | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_EXPIRES_AT', 'expires_at must be in the future');
  }
  const expiresAt = new Date(value);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt <= now) {
    throw new HttpError(400, 'INVALID_EXPIRES_AT', 'expires_at must be in the future');
  }
  return expiresAt;
}

export function parseRotateKeyBody(body: unknown, now: Date): Date | null | undefined {
  if (body === undefined) return undefined;
  const { expires_at: value } = strictBody(body, ['expires_at']);
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string' || !KEY_EXPIRY_TIMESTAMP.test(value)) {
    throw invalid('expires_at', 'expires_at must be an ISO timestamp or null');
  }
  // Date can normalize an impossible day into the following month.
  const calendarDate = value.slice(0, 10);
  if (new Date(calendarDate).getUTCDate() !== Number(calendarDate.slice(8))) {
    throw invalid('expires_at', 'expires_at must be an ISO timestamp or null');
  }
  return parseKeyExpiresAt(value, now);
}

function parseOptionalText(value: unknown, field: string, maxCodePoints: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid(field, `Invalid ${field}`);
  const text = value.trim();
  if (text.length === 0) return null;
  if ([...text].length > maxCodePoints) {
    throw invalid(field, `${field} must be at most ${maxCodePoints} characters`);
  }
  return text;
}

/** Optional API key label: trimmed, at most 80 code points, blank stores as null. */
export function parseKeyLabel(value: unknown): string | null {
  return parseOptionalText(value, 'label', KEY_LABEL_MAX);
}

/** Optional API key description: trimmed, at most 500 code points, blank stores as null. */
export function parseKeyDescription(value: unknown): string | null {
  return parseOptionalText(value, 'description', KEY_DESCRIPTION_MAX);
}

/**
 * Partial update body for PATCH /v1/auth/keys/:id.
 * Accepts either or both of `label` and `description`; rejects empty bodies and unknown fields.
 */
export function parseUpdateKeyMetadataBody(body: unknown): ApiKeyMetadataPatch {
  const record = strictBody(body, ['label', 'description']);
  const patch: ApiKeyMetadataPatch = {};

  if (Object.hasOwn(record, 'label') && record.label !== undefined) {
    patch.label = parseKeyLabel(record.label);
  }
  if (Object.hasOwn(record, 'description') && record.description !== undefined) {
    patch.description = parseKeyDescription(record.description);
  }

  if (!Object.hasOwn(patch, 'label') && !Object.hasOwn(patch, 'description')) {
    throw invalid('', 'At least one of label or description is required');
  }

  return patch;
}

export function parseSignupBody(body: unknown): SignupInput {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid('', 'Invalid request');
  }
  const record = body as Record<string, unknown>;
  return {
    email: parseEmail(record.email),
    password: parsePassword(record.password),
    fullName: parseFullName(record.fullName),
  };
}

export function parseSigninBody(body: unknown): { email: string; password: string } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid('', 'Invalid request');
  }
  const record = body as Record<string, unknown>;
  return {
    email: parseEmail(record.email),
    password: parsePassword(record.password, 1, PASSWORD_MAX),
  };
}

function strictBody(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid('', 'Invalid request');
  }
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw invalid(key, 'Unknown field');
    }
  }
  return record;
}

export function parsePasswordAddBody(body: unknown): { newPassword: string } {
  const record = strictBody(body, ['newPassword']);
  return {
    newPassword: parsePassword(record.newPassword, PASSWORD_MIN, PASSWORD_MAX, 'newPassword'),
  };
}

export function parsePasswordChangeBody(body: unknown): {
  currentPassword: string;
  newPassword: string;
} {
  const record = strictBody(body, ['currentPassword', 'newPassword']);
  return {
    currentPassword: parsePassword(record.currentPassword, 1, PASSWORD_MAX, 'currentPassword'),
    newPassword: parsePassword(record.newPassword, PASSWORD_MIN, PASSWORD_MAX, 'newPassword'),
  };
}

export type GoogleFlowPurpose = 'sign_in' | 'link';

export function parseGoogleStartBody(body: unknown): { purpose: GoogleFlowPurpose } {
  const record = strictBody(body, ['purpose']);
  if (record.purpose !== 'sign_in' && record.purpose !== 'link') {
    throw invalid('purpose', 'Purpose must be sign_in or link');
  }
  return { purpose: record.purpose };
}

export function parseGoogleCompleteBody(body: unknown): {
  completionId: string;
  purpose: GoogleFlowPurpose;
} {
  const record = strictBody(body, ['completionId', 'purpose']);
  if (
    typeof record.completionId !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(record.completionId)
  ) {
    throw invalid('completionId', 'Invalid completion id');
  }
  let purpose: GoogleFlowPurpose = 'sign_in';
  if (record.purpose !== undefined) {
    if (record.purpose !== 'sign_in' && record.purpose !== 'link') {
      throw invalid('purpose', 'Purpose must be sign_in or link');
    }
    purpose = record.purpose;
  }
  return { completionId: record.completionId, purpose };
}

export interface GoogleCallbackQuery {
  state: string;
  code?: string;
  error?: string;
}

export function parseGoogleCallbackQuery(query: unknown): GoogleCallbackQuery | null {
  if (query === null || typeof query !== 'object' || Array.isArray(query)) {
    return null;
  }
  const record = query as Record<string, unknown>;
  if (typeof record.state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(record.state)) {
    return null;
  }
  const parsed: GoogleCallbackQuery = { state: record.state };
  if (typeof record.code === 'string' && record.code.length >= 1 && record.code.length <= 2048) {
    parsed.code = record.code;
  }
  if (typeof record.error === 'string' && record.error.length >= 1 && record.error.length <= 128) {
    parsed.error = record.error;
  }
  return parsed;
}
