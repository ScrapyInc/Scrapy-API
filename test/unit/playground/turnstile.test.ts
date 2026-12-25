import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AppConfig } from '../../../src/config.ts';
import {
  createTurnstileVerifier,
  TURNSTILE_SITEVERIFY_URL,
  TURNSTILE_TIMEOUT_MS,
} from '../../../src/playground/turnstile.ts';
import {
  createTestAuthConfig,
  createTestConfig,
  createTestPlaygroundConfig,
} from '../../fixtures/config.ts';
import { fetchInputUrl, must, parseJsonObject } from '../../helpers/assert.ts';

const SECRET = 'turnstile-secret-key';
const TOKEN = 'turnstile-token-value';
const CLIENT_IP = '203.0.113.10';
const PROD_ORIGIN = 'https://scrapy-dev.pages.dev';
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function productionConfig(overrides: { appOrigin?: string } = {}): AppConfig {
  return createTestConfig({
    logEnv: 'production',
    auth: createTestAuthConfig({
      appOrigin: overrides.appOrigin ?? PROD_ORIGIN,
    }),
    playground: createTestPlaygroundConfig({
      enabled: true,
      turnstileSecretKey: SECRET,
    }),
  });
}

function nonProductionConfig(): AppConfig {
  return createTestConfig({
    logEnv: 'test',
    auth: createTestAuthConfig({ appOrigin: 'http://localhost:5173' }),
    playground: createTestPlaygroundConfig({
      enabled: true,
      turnstileSecretKey: SECRET,
    }),
  });
}

test('posts the token, secret, client IP, and a fresh server-generated UUID to Siteverify', async () => {
  const requests: { url: URL; init?: RequestInit }[] = [];
  const fetchStub: typeof fetch = (input, init) => {
    requests.push({ url: new URL(fetchInputUrl(input)), init });
    return Promise.resolve(
      Response.json({ success: true, hostname: 'scrapy-dev.pages.dev' }),
    );
  };
  const verifier = createTurnstileVerifier(productionConfig(), {
    fetch: fetchStub,
  });

  assert.deepEqual(
    await verifier.verify({ token: TOKEN, remoteIp: CLIENT_IP }),
    { status: 'verified' },
  );
  assert.deepEqual(
    await verifier.verify({ token: TOKEN, remoteIp: CLIENT_IP }),
    { status: 'verified' },
  );

  assert.equal(
    TURNSTILE_SITEVERIFY_URL,
    'https://challenges.cloudflare.com/turnstile/v0/siteverify',
  );
  assert.equal(TURNSTILE_TIMEOUT_MS, 5_000);
  assert.equal(requests.length, 2);

  const keys: unknown[] = [];
  for (const request of requests) {
    const init = must(request.init, 'expected init');
    assert.equal(request.url.href, TURNSTILE_SITEVERIFY_URL);
    assert.equal(init.method, 'POST');
    assert.deepEqual(init.headers, {
      'Content-Type': 'application/json',
    });
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    const body = parseJsonObject(
      typeof init.body === 'string' ? init.body : '',
    );
    assert.deepEqual(Object.keys(body), [
      'secret',
      'response',
      'remoteip',
      'idempotency_key',
    ]);
    assert.equal(body.secret, SECRET);
    assert.equal(body.response, TOKEN);
    assert.equal(body.remoteip, CLIENT_IP);
    assert.equal(typeof body.idempotency_key, 'string');
    if (typeof body.idempotency_key === 'string') {
      assert.match(body.idempotency_key, UUID_PATTERN);
    }
    keys.push(body.idempotency_key);
  }
  assert.notEqual(keys[0], keys[1]);
});

test('preserves a supplied UUID idempotency key and replaces a non-UUID one', async () => {
  const keys: unknown[] = [];
  const fetchStub: typeof fetch = (_input, init) => {
    const body = parseJsonObject(
      typeof init?.body === 'string' ? init.body : '',
    );
    keys.push(body.idempotency_key);
    return Promise.resolve(Response.json({ success: true }));
  };
  const generatedKey = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const verifier = createTurnstileVerifier(productionConfig(), {
    fetch: fetchStub,
    generateIdempotencyKey: () => generatedKey,
  });

  const supplied = '11111111-1111-4111-8111-111111111111';
  assert.deepEqual(
    await verifier.verify({
      token: TOKEN,
      remoteIp: CLIENT_IP,
      idempotencyKey: supplied,
    }),
    { status: 'verified' },
  );
  assert.deepEqual(
    await verifier.verify({
      token: TOKEN,
      remoteIp: CLIENT_IP,
      idempotencyKey: 'request-1',
    }),
    { status: 'verified' },
  );
  assert.deepEqual(keys, [supplied, generatedKey]);
});

test('accepts production responses whose hostname matches or is absent', async () => {
  const responses = [
    { success: true, hostname: 'scrapy-dev.pages.dev' },
    { success: true, hostname: 'Scrapy-Dev.Pages.Dev' },
    { success: true },
  ];
  for (const responseBody of responses) {
    const verifier = createTurnstileVerifier(productionConfig(), {
      fetch: () => Promise.resolve(Response.json(responseBody)),
    });
    assert.deepEqual(
      await verifier.verify({ token: TOKEN, remoteIp: CLIENT_IP }),
      { status: 'verified' },
      JSON.stringify(responseBody),
    );
  }
});

test('rejects a verified challenge whose production hostname does not match the configured origin', async () => {
  const hostnames = ['evil.example', 'scrapy-dev.pages.dev.evil.example', ''];
  for (const hostname of hostnames) {
    const verifier = createTurnstileVerifier(productionConfig(), {
      fetch: () => Promise.resolve(Response.json({ success: true, hostname })),
    });
    assert.deepEqual(
      await verifier.verify({ token: TOKEN, remoteIp: CLIENT_IP }),
      { status: 'rejected', reason: 'hostname_mismatch' },
      hostname,
    );
  }
});

test('does not enforce the production hostname check outside production', async () => {
  const verifier = createTurnstileVerifier(nonProductionConfig(), {
    fetch: () =>
      Promise.resolve(
        Response.json({ success: true, hostname: 'other.example' }),
      ),
  });
  assert.deepEqual(
    await verifier.verify({ token: TOKEN, remoteIp: CLIENT_IP }),
    { status: 'verified' },
  );
});

test('reports a failed challenge distinctly and omits credentials from the result', async () => {
  const verifier = createTurnstileVerifier(productionConfig(), {
    fetch: () =>
      Promise.resolve(
        Response.json({
          success: false,
          hostname: 'scrapy-dev.pages.dev',
          'error-codes': ['invalid-input-response', TOKEN, SECRET],
        }),
      ),
  });
  const result = await verifier.verify({ token: TOKEN, remoteIp: CLIENT_IP });
  assert.deepEqual(result, { status: 'rejected', reason: 'challenge_failed' });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(TOKEN), false);
  assert.equal(serialized.includes(SECRET), false);
});

test('distinguishes provider errors and network failures from rejected challenges', async () => {
  for (const status of [400, 429, 500, 503]) {
    const verifier = createTurnstileVerifier(productionConfig(), {
      fetch: () =>
        Promise.resolve(
          Response.json(
            { success: true, hostname: 'scrapy-dev.pages.dev' },
            { status },
          ),
        ),
    });
    assert.deepEqual(
      await verifier.verify({ token: TOKEN, remoteIp: CLIENT_IP }),
      { status: 'unavailable', reason: 'provider_error' },
      `HTTP ${status}`,
    );
  }

  const network = createTurnstileVerifier(productionConfig(), {
    fetch: () =>
      Promise.reject(new Error(`socket reset for ${TOKEN} ${SECRET}`)),
  });
  const networkResult = await network.verify({
    token: TOKEN,
    remoteIp: CLIENT_IP,
  });
  assert.deepEqual(networkResult, { status: 'unavailable', reason: 'network' });
  const serialized = JSON.stringify(networkResult);
  assert.equal(serialized.includes(TOKEN), false);
  assert.equal(serialized.includes(SECRET), false);
});

test('classifies malformed Siteverify bodies as unusable responses', async () => {
  const unparseable = createTurnstileVerifier(productionConfig(), {
    fetch: () => Promise.resolve(new Response(`not json ${TOKEN} ${SECRET}`)),
  });
  const parseResult = await unparseable.verify({
    token: TOKEN,
    remoteIp: CLIENT_IP,
  });
  assert.deepEqual(parseResult, {
    status: 'unavailable',
    reason: 'unusable_response',
  });
  assert.equal(JSON.stringify(parseResult).includes(TOKEN), false);
  assert.equal(JSON.stringify(parseResult).includes(SECRET), false);

  const invalidBodies: unknown[] = [
    null,
    [],
    {},
    { success: 'true' },
    { success: 1 },
    { success: true, hostname: 42 },
    { success: false, hostname: null },
  ];
  for (const body of invalidBodies) {
    const verifier = createTurnstileVerifier(productionConfig(), {
      fetch: () => Promise.resolve(Response.json(body)),
    });
    assert.deepEqual(
      await verifier.verify({ token: TOKEN, remoteIp: CLIENT_IP }),
      { status: 'unavailable', reason: 'unusable_response' },
      JSON.stringify(body),
    );
  }
});

test('bounds Siteverify with the configured timeout and classifies timeouts separately', async () => {
  assert.equal(TURNSTILE_TIMEOUT_MS, 5_000);

  const captured: { signal: AbortSignal | undefined } = { signal: undefined };
  const hanging = createTurnstileVerifier(productionConfig(), {
    timeoutMs: 5,
    fetch: (_input, init) => {
      captured.signal = init?.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    },
  });
  assert.deepEqual(
    await hanging.verify({ token: TOKEN, remoteIp: CLIENT_IP }),
    {
      status: 'unavailable',
      reason: 'timeout',
    },
  );
  assert.equal(captured.signal?.aborted, true);

  const abortAware = createTurnstileVerifier(productionConfig(), {
    timeoutMs: 5,
    fetch: (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            reject(new Error(`aborted ${TOKEN} ${SECRET}`));
          },
          { once: true },
        );
      }),
  });
  const abortResult = await abortAware.verify({
    token: TOKEN,
    remoteIp: CLIENT_IP,
  });
  assert.deepEqual(abortResult, { status: 'unavailable', reason: 'timeout' });
  assert.equal(JSON.stringify(abortResult).includes(TOKEN), false);
  assert.equal(JSON.stringify(abortResult).includes(SECRET), false);
});

test('fails closed without calling Siteverify when the secret is not configured', async () => {
  const state = { called: false };
  const verifier = createTurnstileVerifier(createTestConfig(), {
    fetch: () => {
      state.called = true;
      return Promise.resolve(Response.json({ success: true }));
    },
  });
  assert.deepEqual(
    await verifier.verify({ token: TOKEN, remoteIp: CLIENT_IP }),
    {
      status: 'unavailable',
      reason: 'not_configured',
    },
  );
  assert.equal(state.called, false);
});

test('rejects an invalid production origin without exposing the secret', () => {
  assert.throws(
    () => createTurnstileVerifier(productionConfig({ appOrigin: 'not a url' })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'Invalid Turnstile configuration');
      assert.equal(error.message.includes(SECRET), false);
      return true;
    },
  );
});
