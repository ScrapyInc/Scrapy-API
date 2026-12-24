import assert from 'node:assert/strict';
import { test } from 'node:test';

import { errorBody, HttpError, mapError } from '../../../src/http/errors.ts';

test('mapError preserves the auth error codes and details', () => {
  const codes: Array<[number, string]> = [
    [400, 'GOOGLE_FLOW_INVALID'],
    [400, 'GOOGLE_EMAIL_REQUIRED'],
    [400, 'GOOGLE_PROOF_INVALID'],
    [400, 'PASSWORD_REQUIRED'],
    [401, 'UNAUTHORIZED'],
    [403, 'FORBIDDEN'],
    [409, 'AUTH_CONTEXT_CHANGED'],
    [409, 'PASSWORD_ALREADY_SET'],
    [409, 'PASSWORD_REQUIRED'],
    [409, 'GOOGLE_SESSION_CHANGED'],
    [409, 'GOOGLE_EMAIL_IN_USE'],
    [409, 'GOOGLE_LINK_CONFLICT'],
    [429, 'RATE_LIMIT_EXCEEDED'],
    [429, 'GOOGLE_ATTEMPT_LIMIT'],
    [503, 'SERVICE_UNAVAILABLE'],
  ];

  for (const [statusCode, code] of codes) {
    const mapped = mapError(
      new HttpError(statusCode, code, 'message', [{ path: 'email' }]),
    );
    assert.equal(mapped.statusCode, statusCode);
    assert.equal(mapped.code, code);
    assert.equal(mapped.message, 'message');
    assert.deepEqual(mapped.details, [{ path: 'email' }]);
  }
});

test('mapError maps size and media-type failures to their own envelopes', () => {
  assert.deepEqual(mapError({ code: 'FST_ERR_CTP_BODY_TOO_LARGE' }), {
    statusCode: 413,
    code: 'PAYLOAD_TOO_LARGE',
    message: 'Request body too large',
  });
  assert.deepEqual(mapError({ statusCode: 413 }), {
    statusCode: 413,
    code: 'PAYLOAD_TOO_LARGE',
    message: 'Request body too large',
  });
  assert.deepEqual(mapError({ code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE' }), {
    statusCode: 415,
    code: 'UNSUPPORTED_MEDIA_TYPE',
    message: 'Expected uncompressed UTF-8 JSON',
  });
  assert.deepEqual(mapError({ statusCode: 415 }), {
    statusCode: 415,
    code: 'UNSUPPORTED_MEDIA_TYPE',
    message: 'Expected uncompressed UTF-8 JSON',
  });
});

test('errorBody keeps details and the request id', () => {
  const mapped = mapError(
    new HttpError(409, 'CONFLICT', 'Conflict', [{ path: 'email' }]),
  );
  assert.deepEqual(errorBody(mapped, 'request-1'), {
    error: {
      code: 'CONFLICT',
      message: 'Conflict',
      details: [{ path: 'email' }],
    },
    requestId: 'request-1',
  });
});
