import type { LogMeta } from './types.ts';

const SENSITIVE_KEY = /authorization|cookie|password|token|secret/i;
const CREDENTIAL_IN_TEXT = /:\/\/[^\s/@]+@/g;

export function sanitizeMeta(meta: LogMeta): LogMeta {
  const copy: LogMeta = { ...meta };
  delete copy.q;
  delete copy.query;
  return redactRecord(copy, 0);
}

export function scrubText(value: string): string {
  return value.replace(CREDENTIAL_IN_TEXT, '://[redacted]@');
}

function redactError(value: Error, depth: number): LogMeta {
  const code = 'code' in value ? value.code : undefined;
  return {
    name: value.name,
    message: scrubText(value.message),
    ...(typeof code === 'string' ? { code } : {}),
    ...(value.cause !== undefined
      ? { cause: redactValue(value.cause, depth + 1) }
      : {}),
  };
}

function redactRecord(value: object, depth: number): LogMeta {
  const output: LogMeta = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'q' || key === 'query') continue;
    output[key] = SENSITIVE_KEY.test(key)
      ? '[redacted]'
      : redactValue(entry, depth + 1);
  }
  return output;
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 12) return '[truncated]';
  if (value instanceof Error) return redactError(value, depth);
  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    return redactRecord(value, depth);
  }
  if (typeof value === 'string') return scrubText(value);
  return value;
}
