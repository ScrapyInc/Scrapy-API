import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import type { JWTVerifyGetKey } from 'jose';

import {
  buildGoogleAuthorizationUrl,
  GOOGLE_AUTH_ENDPOINT,
  GOOGLE_CANONICAL_ISSUER,
  GOOGLE_TOKEN_ENDPOINT,
  GoogleOidcClient,
  googleRedirectUri,
  pkceChallenge,
} from '../../../src/auth/google-oidc.ts';
import { HttpError } from '../../../src/http/errors.ts';
import { createTestAuthConfig } from '../../fixtures/config.ts';
import {
  createGoogleTestAuthority,
  createJsonFetchResponse,
} from '../../fixtures/google.ts';
import { fetchInputUrl, must } from '../../helpers/assert.ts';

const NOW = new Date('2026-12-09T10:00:00.000Z');
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const CLIENT_ID = 'test-google-client-id';
const CLIENT_SECRET = 'test-google-client-secret';

function baseClaims(overrides: { [key: string]: unknown } = {}): {
  [key: string]: unknown;
} {
  return {
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    azp: CLIENT_ID,
    sub: 'google-sub-12345',
    nonce: 'nonce-value-123',
    exp: NOW_SECONDS + 300,
    iat: NOW_SECONDS,
    email: '  Ada@Example.COM  ',
    email_verified: true,
    name: '  Ada Lovelace  ',
    picture: 'https://lh3.googleusercontent.com/a/avatar.png',
    ...overrides,
  };
}

function unsignedJwt(
  payload: { [key: string]: unknown },
  alg = 'none',
): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  return `${encode({ alg, typ: 'JWT' })}.${encode(payload)}.`;
}

async function expectGoogleError(
  promise: Promise<unknown>,
  statusCode: number,
  code: string,
): Promise<HttpError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof HttpError,
    `Expected HttpError, got ${String(caught)}`,
  );
  assert.equal(caught.statusCode, statusCode);
  assert.equal(caught.code, code);
  return caught;
}

test('B15/B16: googleRedirectUri and buildGoogleAuthorizationUrl match the exact OAuth parameters', () => {
  assert.equal(
    googleRedirectUri('https://scrapy-dev.pages.dev'),
    'https://scrapy-dev.pages.dev/v1/auth/google/callback',
  );
  assert.equal(
    googleRedirectUri('http://localhost:5173'),
    'http://localhost:5173/v1/auth/google/callback',
  );
  assert.throws(() => googleRedirectUri('https://scrapy-dev.pages.dev/'));
  assert.throws(() => googleRedirectUri('https://scrapy-dev.pages.dev/path'));

  const verifier = 'v'.repeat(43);
  const urlString = buildGoogleAuthorizationUrl(
    createTestAuthConfig({
      appOrigin: 'https://scrapy-dev.pages.dev',
      googleClientId: CLIENT_ID,
    }),
    {
      state: 's'.repeat(43),
      nonce: 'n'.repeat(43),
      codeVerifier: verifier,
    },
  );
  const parsed = new URL(urlString);
  assert.equal(`${parsed.origin}${parsed.pathname}`, GOOGLE_AUTH_ENDPOINT);
  assert.equal(parsed.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(
    parsed.searchParams.get('redirect_uri'),
    'https://scrapy-dev.pages.dev/v1/auth/google/callback',
  );
  assert.equal(parsed.searchParams.get('response_type'), 'code');
  assert.equal(parsed.searchParams.get('scope'), 'openid email profile');
  assert.equal(parsed.searchParams.get('prompt'), 'select_account');
  assert.equal(parsed.searchParams.get('state'), 's'.repeat(43));
  assert.equal(parsed.searchParams.get('nonce'), 'n'.repeat(43));
  assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
  const expectedChallenge = createHash('sha256')
    .update(verifier, 'utf8')
    .digest('base64url');
  assert.equal(pkceChallenge(verifier), expectedChallenge);
  assert.equal(parsed.searchParams.get('code_challenge'), expectedChallenge);
  assert.equal(parsed.searchParams.has('access_type'), false);
});

test('B17: exchangeCode sends exact form params, discards access/refresh tokens, and enforces timeout/no-redirect', async () => {
  const authority = await createGoogleTestAuthority();
  const idToken = await authority.signIdToken(baseClaims());

  const captured: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchStub: typeof fetch = (input, init) => {
    captured.push({ url: fetchInputUrl(input), init });
    return Promise.resolve(
      createJsonFetchResponse(200, {
        id_token: idToken,
        access_token: 'secret-access-token-must-be-discarded',
        refresh_token: 'secret-refresh-token-must-be-discarded',
        token_type: 'Bearer',
      }),
    );
  };
  const client = new GoogleOidcClient(
    createTestAuthConfig({
      appOrigin: 'http://localhost:5173',
      googleClientId: CLIENT_ID,
      googleClientSecret: CLIENT_SECRET,
    }),
    {
      jwks: authority.jwks,
      now: () => NOW,
      fetch: fetchStub,
    },
  );

  const identity = await client.exchangeAndVerify({
    code: 'auth-code-1',
    codeVerifier: 'verifier-1',
    expectedNonce: 'nonce-value-123',
  });

  assert.equal(captured.length, 1);
  const call = must(captured[0], 'expected token exchange call');
  const init = must(call.init, 'expected fetch init');
  assert.equal(call.url, GOOGLE_TOKEN_ENDPOINT);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'manual');
  assert.ok(init.signal instanceof AbortSignal);

  const form = new URLSearchParams(
    typeof init.body === 'string' ? init.body : '',
  );
  assert.equal(form.get('code'), 'auth-code-1');
  assert.equal(form.get('client_id'), CLIENT_ID);
  assert.equal(form.get('client_secret'), CLIENT_SECRET);
  assert.equal(
    form.get('redirect_uri'),
    'http://localhost:5173/v1/auth/google/callback',
  );
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('code_verifier'), 'verifier-1');

  assert.deepEqual(identity, {
    issuer: GOOGLE_CANONICAL_ISSUER,
    subject: 'google-sub-12345',
    email: 'ada@example.com',
    emailVerified: true,
    name: 'Ada Lovelace',
    picture: 'https://lh3.googleusercontent.com/a/avatar.png',
  });
  assert.equal(JSON.stringify(identity).includes('secret-access-token'), false);
  assert.equal(
    JSON.stringify(identity).includes('secret-refresh-token'),
    false,
  );
});

test('B17: exchangeCode maps invalid_grant to 400 GOOGLE_PROOF_INVALID and other provider/network failures to sanitized 503 without retries', async () => {
  const authority = await createGoogleTestAuthority();
  const config = createTestAuthConfig();

  let invalidGrantCalls = 0;
  const invalidGrantFetch: typeof fetch = () => {
    invalidGrantCalls += 1;
    return Promise.resolve(
      createJsonFetchResponse(400, {
        error: 'invalid_grant',
        error_description: 'Sensitive upstream grant error detail',
      }),
    );
  };
  const invalidGrantClient = new GoogleOidcClient(config, {
    jwks: authority.jwks,
    fetch: invalidGrantFetch,
  });
  const grantErr = await expectGoogleError(
    invalidGrantClient.exchangeCode({ code: 'bad', codeVerifier: 'v' }),
    400,
    'GOOGLE_PROOF_INVALID',
  );
  assert.equal(grantErr.message.includes('Sensitive upstream'), false);
  assert.equal(invalidGrantCalls, 1);

  for (const responseFactory of [
    () =>
      createJsonFetchResponse(400, {
        error: 'invalid_client',
        error_description: 'secret hint',
      }),
    () =>
      createJsonFetchResponse(500, {
        error: 'server_error',
        error_description: 'stack trace',
      }),
    () =>
      createJsonFetchResponse(200, { access_token: 'only-access-no-id-token' }),
    () => createJsonFetchResponse(200, { id_token: '   ' }),
    () => new Response('not-json', { status: 200 }),
    () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example' },
      }),
  ]) {
    let calls = 0;
    const responseFetch: typeof fetch = () => {
      calls += 1;
      return Promise.resolve(responseFactory());
    };
    const client = new GoogleOidcClient(config, {
      jwks: authority.jwks,
      fetch: responseFetch,
    });
    const err = await expectGoogleError(
      client.exchangeCode({ code: 'c', codeVerifier: 'v' }),
      503,
      'SERVICE_UNAVAILABLE',
    );
    assert.equal(calls, 1);
    assert.equal(err.message, 'Google sign-in is temporarily unavailable.');
  }

  let networkCalls = 0;
  const networkFetch: typeof fetch = () => {
    networkCalls += 1;
    return Promise.reject(new Error('ECONNREFUSED 10.0.0.5:443'));
  };
  const networkFail = new GoogleOidcClient(config, {
    jwks: authority.jwks,
    fetch: networkFetch,
  });
  const netErr = await expectGoogleError(
    networkFail.exchangeCode({ code: 'c', codeVerifier: 'v' }),
    503,
    'SERVICE_UNAVAILABLE',
  );
  assert.equal(networkCalls, 1);
  assert.equal(netErr.message.includes('ECONNREFUSED'), false);

  let aborted = false;
  const hangingFetch: typeof fetch = (_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      });
    });
  const hanging = new GoogleOidcClient(config, {
    jwks: authority.jwks,
    tokenTimeoutMs: 25,
    fetch: hangingFetch,
  });
  await expectGoogleError(
    hanging.exchangeCode({ code: 'c', codeVerifier: 'v' }),
    503,
    'SERVICE_UNAVAILABLE',
  );
  assert.equal(aborted, true);
});

test('B17: verifyIdToken accepts canonical/bare Google issuer and sanitizes optional claims', async () => {
  const authority = await createGoogleTestAuthority();
  const client = new GoogleOidcClient(
    createTestAuthConfig({ googleClientId: CLIENT_ID }),
    {
      jwks: authority.jwks,
      now: () => NOW,
    },
  );

  const bareIssuer = await authority.signIdToken(
    baseClaims({
      iss: 'accounts.google.com',
      azp: undefined,
      email_verified: 'true',
      name: `  <b>Ada</b>\u0000 ${'x'.repeat(140)} `,
      picture: 'http://insecure.example/avatar.png',
    }),
  );
  const identity = await client.verifyIdToken(bareIssuer, 'nonce-value-123');
  assert.equal(identity.issuer, 'https://accounts.google.com');
  assert.equal(identity.emailVerified, false);
  assert.equal(identity.picture, undefined);
  const name = must(identity.name, 'expected sanitized name');
  assert.equal(name.includes('<'), false);
  assert.equal(name.includes('>'), false);
  assert.equal(name.length, 120);

  const oversizedPicture = await authority.signIdToken(
    baseClaims({
      picture: `https://example.com/${'a'.repeat(500)}`,
    }),
  );
  const noPic = await client.verifyIdToken(oversizedPicture, 'nonce-value-123');
  assert.equal(noPic.picture, undefined);
});

test('B17: verifyIdToken rejects alg!=RS256 before JWKS and rejects bad key/issuer/aud/azp/nonce/exp/sub with 400', async () => {
  const authority = await createGoogleTestAuthority();
  let jwksCalls = 0;
  const countingJwks: JWTVerifyGetKey = async (protectedHeader, token) => {
    jwksCalls += 1;
    return authority.jwks(protectedHeader, token);
  };

  const client = new GoogleOidcClient(
    createTestAuthConfig({ googleClientId: CLIENT_ID }),
    {
      jwks: countingJwks,
      now: () => NOW,
    },
  );

  await expectGoogleError(
    client.verifyIdToken(unsignedJwt(baseClaims(), 'none'), 'nonce-value-123'),
    400,
    'GOOGLE_PROOF_INVALID',
  );
  assert.equal(jwksCalls, 0);

  await expectGoogleError(
    client.verifyIdToken('', 'nonce-value-123'),
    400,
    'GOOGLE_PROOF_INVALID',
  );
  await expectGoogleError(
    client.verifyIdToken('not-a-jwt', 'nonce-value-123'),
    400,
    'GOOGLE_PROOF_INVALID',
  );
  assert.equal(jwksCalls, 0);

  const wrongKey = await authority.signWrongKeyIdToken(baseClaims());
  await expectGoogleError(
    client.verifyIdToken(wrongKey, 'nonce-value-123'),
    400,
    'GOOGLE_PROOF_INVALID',
  );

  const badClaimCases: Array<[string, { [key: string]: unknown }]> = [
    ['wrong issuer', { iss: 'https://evil.example' }],
    ['wrong audience', { aud: 'other-client' }],
    ['multi audience', { aud: [CLIENT_ID, 'other-client'] }],
    ['wrong azp', { azp: 'other-client' }],
    ['wrong nonce', { nonce: 'wrong-nonce' }],
    ['missing nonce', { nonce: undefined }],
    ['expired', { exp: NOW_SECONDS }],
    ['non-integer exp', { exp: NOW_SECONDS + 10.5 }],
    ['missing sub', { sub: undefined }],
    ['empty sub', { sub: '' }],
    ['overlong sub', { sub: 'a'.repeat(256) }],
  ];

  for (const [label, overrides] of badClaimCases) {
    const token = await authority.signIdToken(baseClaims(overrides));
    await expectGoogleError(
      client.verifyIdToken(token, 'nonce-value-123'),
      400,
      'GOOGLE_PROOF_INVALID',
    );
    assert.ok(label.length > 0);
  }
});
