import { z } from 'zod';

export const BODY_LIMIT_BYTES = 64 * 1024;

export interface FieldDetail {
  path: string;
  runId?: string;
}

export interface ErrorResponseBody {
  error: {
    code: string;
    message: string;
    details?: FieldDetail[];
    supportedCountries?: readonly string[];
  };
  requestId: string;
}

export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: FieldDetail[] | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: FieldDetail[],
    retryAfterSeconds?: number,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class UnsupportedCountryError extends HttpError {
  readonly supportedCountries: readonly string[];

  constructor(supportedCountries: readonly string[]) {
    super(400, 'UNSUPPORTED_COUNTRY', 'Country is not supported');
    this.supportedCountries = supportedCountries;
  }
}

const ValidationParamsSchema = z.object({
  additionalProperty: z.string().optional().catch(undefined),
  missingProperty: z.string().optional().catch(undefined),
});

const ValidationIssueSchema = z.object({
  instancePath: z.string().optional().catch(undefined),
  message: z.string().optional().catch(undefined),
  params: ValidationParamsSchema.optional().catch(undefined),
});

const ThrownHttpErrorSchema = z.object({
  statusCode: z.number().optional().catch(undefined),
  code: z.string().optional().catch(undefined),
  message: z.string().optional().catch(undefined),
  validation: z.array(ValidationIssueSchema).optional().catch(undefined),
});

type ValidationIssue = z.infer<typeof ValidationIssueSchema>;
type ThrownHttpError = z.infer<typeof ThrownHttpErrorSchema>;

export interface MappedError {
  statusCode: number;
  code: string;
  message: string;
  details?: FieldDetail[];
  supportedCountries?: readonly string[];
  retryAfterSeconds?: number;
}

const STATUS_ERROR_MAP: ReadonlyMap<number, MappedError> = new Map([
  [
    400,
    { statusCode: 400, code: 'VALIDATION_ERROR', message: 'Invalid request' },
  ],
  [
    401,
    {
      statusCode: 401,
      code: 'UNAUTHORIZED',
      message: 'Missing or invalid credential',
    },
  ],
  [
    403,
    {
      statusCode: 403,
      code: 'FORBIDDEN',
      message: 'Credential is not allowed for this route',
    },
  ],
  [404, { statusCode: 404, code: 'NOT_FOUND', message: 'Not found' }],
  [
    409,
    {
      statusCode: 409,
      code: 'CONFLICT',
      message: 'Request conflicts with an active refresh',
    },
  ],
  [
    429,
    {
      statusCode: 429,
      code: 'RATE_LIMITED',
      message: 'Rate limit exceeded',
    },
  ],
  [
    503,
    {
      statusCode: 503,
      code: 'UNAVAILABLE',
      message: 'Service unavailable',
    },
  ],
]);

function mapFastifyError(thrown: ThrownHttpError): MappedError | undefined {
  if (
    thrown.code === 'FST_ERR_CTP_BODY_TOO_LARGE' ||
    thrown.statusCode === 413
  ) {
    return {
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request body too large',
    };
  }
  if (
    thrown.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' ||
    thrown.statusCode === 415
  ) {
    return {
      statusCode: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: 'Expected uncompressed UTF-8 JSON',
    };
  }
  if (
    thrown.code === 'FST_ERR_CTP_INVALID_JSON' ||
    thrown.code === 'FST_ERR_CTP_INVALID_JSON_BODY'
  ) {
    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'request body must be valid JSON',
    };
  }
  if (Array.isArray(thrown.validation)) {
    const details = thrown.validation.map((issue) => ({
      path: validationPath(issue),
    }));
    const first = thrown.validation[0]?.message;
    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: first ? `Invalid request: ${first}` : 'Invalid request',
      details,
    };
  }
  return undefined;
}

export function mapError(error: unknown): MappedError {
  if (error instanceof HttpError) {
    return {
      statusCode: error.statusCode,
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
      ...(error instanceof UnsupportedCountryError
        ? { supportedCountries: error.supportedCountries }
        : {}),
      ...(error.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: error.retryAfterSeconds }
        : {}),
    };
  }

  const parsedThrown = ThrownHttpErrorSchema.safeParse(error);
  const thrown = parsedThrown.success ? parsedThrown.data : {};
  const fastifyError = mapFastifyError(thrown);
  if (fastifyError !== undefined) {
    return fastifyError;
  }

  const statusMapped =
    thrown.statusCode === undefined
      ? undefined
      : STATUS_ERROR_MAP.get(thrown.statusCode);
  if (statusMapped !== undefined) {
    return { ...statusMapped };
  }
  return {
    statusCode: 500,
    code: 'INTERNAL_ERROR',
    message: 'Unexpected failure',
  };
}

export function errorBody(
  mapped: MappedError,
  requestId: string,
): ErrorResponseBody {
  return {
    error: {
      code: mapped.code,
      message: mapped.message,
      ...(mapped.details ? { details: mapped.details } : {}),
      ...(mapped.supportedCountries
        ? { supportedCountries: mapped.supportedCountries }
        : {}),
    },
    requestId,
  };
}

function validationPath(issue: ValidationIssue): string {
  const additional = issue.params?.additionalProperty;
  if (typeof additional === 'string') return additional;
  const missing = issue.params?.missingProperty;
  if (typeof missing === 'string') return missing;
  return (issue.instancePath ?? '').replace(/^\//, '').replaceAll('/', '.');
}
