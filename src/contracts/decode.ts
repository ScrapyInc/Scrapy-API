import type { z } from 'zod';

import { type FieldDetail, HttpError } from '../http/errors.ts';
import type { Logger, LogMeta } from '../logger/types.ts';

export interface BoundaryDecodeOptions {
  logger: Pick<Logger, 'error'>;
  message: string;
  context?: LogMeta;
  error?: () => HttpError;
}

export function decodeWithSchema<T>(
  schema: z.ZodType<T>,
  value: unknown,
): T | undefined {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  return parsed.data;
}

export function decodeHttpInput<T>(
  schema: z.ZodType<T>,
  value: unknown,
  mapFailure: (error: z.ZodError) => HttpError,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw mapFailure(parsed.error);
  }
  return parsed.data;
}

export function decodeBoundary<T>(
  schema: z.ZodType<T>,
  value: unknown,
  options: BoundaryDecodeOptions,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    options.logger.error(options.message, options.context);
    if (options.error !== undefined) {
      throw options.error();
    }
    throw new HttpError(
      503,
      'UNAVAILABLE',
      'Database unavailable',
      undefined,
      5,
    );
  }
  return parsed.data;
}

export function parseJsonUnknown(
  raw: string,
): { ok: true; value: unknown } | { ok: false } {
  try {
    const value: unknown = JSON.parse(raw);
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

function formatPathSegment(segment: PropertyKey): string {
  if (typeof segment === 'symbol') {
    return segment.description ?? '';
  }
  return String(segment);
}

export function zodIssueDetails(error: z.ZodError): FieldDetail[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(formatPathSegment).join('.'),
  }));
}
