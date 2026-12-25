import { z } from 'zod';

import type { ApiKeyMetadataPatch } from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';

const UnknownObjectSchema = z.looseObject({});
const LOCAL_PART_CHARS = /^[A-Za-z0-9_'+.-]+$/;
const LOCAL_PART_END = /^[A-Za-z0-9_+-]$/;
const DOMAIN_LABEL = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const DOMAIN_TLD = /^[A-Za-z]{2,}$/;
const EMAIL_MAX = 254;
const FULL_NAME_MAX = 120;
const PASSWORD_MIN = 10;
const PASSWORD_MAX = 128;

function isValidEmail(email: string): boolean {
  const atIndex = email.indexOf('@');
  if (atIndex <= 0 || atIndex !== email.lastIndexOf('@')) return false;
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  if (local.startsWith('.') || local.includes('..')) return false;
  if (!LOCAL_PART_CHARS.test(local) || !LOCAL_PART_END.test(local.slice(-1))) {
    return false;
  }
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  const tld = labels.pop();
  if (tld === undefined || !DOMAIN_TLD.test(tld)) return false;
  return labels.every((label) => DOMAIN_LABEL.test(label));
}

export interface SignupInput {
  email: string;
  password: string;
  fullName: string | null;
}

function invalid(path: string, message: string): HttpError {
  return new HttpError(400, 'VALIDATION_ERROR', message, [{ path }]);
}

export function tryParseEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length === 0 || email.length > EMAIL_MAX || !isValidEmail(email)) {
    return null;
  }
  return email;
}

function parseEmail(value: unknown): string {
  const email = tryParseEmail(value);
  if (email === null) {
    throw invalid('email', 'Invalid email');
  }
  return email;
}

function parsePassword(
  value: unknown,
  min: number = PASSWORD_MIN,
  max: number = PASSWORD_MAX,
  path: string = 'password',
): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw invalid(path, `Password must be ${min} to ${max} characters`);
  }
  return value;
}

function parseFullName(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid('fullName', 'Invalid full name');
  const fullName = value.trim();
  if (
    fullName.length < 1 ||
    fullName.length > FULL_NAME_MAX ||
    /[<>]/.test(fullName)
  ) {
    throw invalid('fullName', 'Invalid full name');
  }
  return fullName;
}

const KEY_LABEL_MAX = 80;
const KEY_DESCRIPTION_MAX = 500;
const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}T$/;
const ISO_TIME_HMS = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;
const ISO_OFFSET_HM = /^[+-](?:[01]\d|2[0-3]):[0-5]\d$/;
const DIGITS_ONLY = /^\d+$/;

function isKeyExpiryTimestamp(value: string): boolean {
  if (value.length < 20 || !ISO_DATE_PREFIX.test(value.slice(0, 11))) {
    return false;
  }
  if (!ISO_TIME_HMS.test(value.slice(11, 19))) return false;
  let offsetStart = 19;
  if (value[offsetStart] === '.') {
    const relativeEnd = value.slice(offsetStart + 1).search(/[Zz+-]/);
    const endIdx = relativeEnd === -1 ? -1 : offsetStart + 1 + relativeEnd;
    const frac =
      endIdx > offsetStart ? value.slice(offsetStart + 1, endIdx) : '';
    if (!DIGITS_ONLY.test(frac)) return false;
    offsetStart = endIdx;
  }
  const zone = value.slice(offsetStart);
  if (zone === 'Z' || zone === 'z') return true;
  return ISO_OFFSET_HM.test(zone);
}

function countCodePoints(text: string): number {
  let count = 0;
  let index = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index);
    index += codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}

export function parseKeyExpiresAt(value: unknown, now: Date): Date | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new HttpError(
      400,
      'INVALID_EXPIRES_AT',
      'expires_at must be in the future',
    );
  }
  const expiresAt = new Date(value);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt <= now) {
    throw new HttpError(
      400,
      'INVALID_EXPIRES_AT',
      'expires_at must be in the future',
    );
  }
  return expiresAt;
}

export function parseRotateKeyBody(
  body: unknown,
  now: Date,
): Date | null | undefined {
  if (body === undefined) return undefined;
  const { expires_at: value } = strictBody(body, ['expires_at']);
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string' || !isKeyExpiryTimestamp(value)) {
    throw invalid('expires_at', 'expires_at must be an ISO timestamp or null');
  }
  const calendarDate = value.slice(0, 10);
  if (new Date(calendarDate).getUTCDate() !== Number(calendarDate.slice(8))) {
    throw invalid('expires_at', 'expires_at must be an ISO timestamp or null');
  }
  return parseKeyExpiresAt(value, now);
}

function parseOptionalText(
  value: unknown,
  field: string,
  maxCodePoints: number,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid(field, `Invalid ${field}`);
  const text = value.trim();
  if (text.length === 0) return null;
  if (countCodePoints(text) > maxCodePoints) {
    throw invalid(
      field,
      `${field} must be at most ${maxCodePoints} characters`,
    );
  }
  return text;
}

export function parseKeyLabel(value: unknown): string | null {
  return parseOptionalText(value, 'label', KEY_LABEL_MAX);
}

export function parseKeyDescription(value: unknown): string | null {
  return parseOptionalText(value, 'description', KEY_DESCRIPTION_MAX);
}

export function parseUpdateKeyMetadataBody(body: unknown): ApiKeyMetadataPatch {
  const record = strictBody(body, ['label', 'description']);
  const patch: ApiKeyMetadataPatch = {};

  if (Object.hasOwn(record, 'label') && record.label !== undefined) {
    patch.label = parseKeyLabel(record.label);
  }
  if (
    Object.hasOwn(record, 'description') &&
    record.description !== undefined
  ) {
    patch.description = parseKeyDescription(record.description);
  }

  if (!Object.hasOwn(patch, 'label') && !Object.hasOwn(patch, 'description')) {
    throw invalid('', 'At least one of label or description is required');
  }

  return patch;
}

function decodeRequestObject(body: unknown): { [key: string]: unknown } {
  const parsed = UnknownObjectSchema.safeParse(body);
  if (!parsed.success) {
    throw invalid('', 'Invalid request');
  }
  return parsed.data;
}

export function parseSignupBody(body: unknown): SignupInput {
  const record = decodeRequestObject(body);
  return {
    email: parseEmail(record.email),
    password: parsePassword(record.password),
    fullName: parseFullName(record.fullName),
  };
}

export function parseSigninBody(body: unknown): {
  email: string;
  password: string;
} {
  const record = decodeRequestObject(body);
  return {
    email: parseEmail(record.email),
    password: parsePassword(record.password, 1, PASSWORD_MAX),
  };
}

function strictBody(
  body: unknown,
  allowed: readonly string[],
): { [key: string]: unknown } {
  const record = decodeRequestObject(body);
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
    newPassword: parsePassword(
      record.newPassword,
      PASSWORD_MIN,
      PASSWORD_MAX,
      'newPassword',
    ),
  };
}

export function parsePasswordChangeBody(body: unknown): {
  currentPassword: string;
  newPassword: string;
} {
  const record = strictBody(body, ['currentPassword', 'newPassword']);
  return {
    currentPassword: parsePassword(
      record.currentPassword,
      1,
      PASSWORD_MAX,
      'currentPassword',
    ),
    newPassword: parsePassword(
      record.newPassword,
      PASSWORD_MIN,
      PASSWORD_MAX,
      'newPassword',
    ),
  };
}

export type GoogleFlowPurpose = 'sign_in' | 'link';

export function parseGoogleStartBody(body: unknown): {
  purpose: GoogleFlowPurpose;
} {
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
