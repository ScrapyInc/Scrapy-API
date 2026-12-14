import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';

import { buildApp } from '../../../src/app.ts';
import { csrfProof } from '../../../src/auth/csrf.ts';
import { digestSessionSecret, generateSessionSecret } from '../../../src/auth/session.ts';
import type { CatalogStore } from '../../../src/db/catalog.ts';
import type { ServiceStore, User, UserSession } from '../../../src/db/service/types.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import type { RefreshStore } from '../../../src/refresh/store.ts';
import { createTestAuthConfig, createTestConfig } from '../../fixtures/config.ts';
import { testSearchConfig } from '../../fixtures/search-config.ts';
import { FakeAuthStore } from './fake-store.ts';

process.env.API_KEY_PEPPER ??= 'test-pepper-32-characters-minimum-length';

const NOW = new Date('2026-12-09T10:00:00.000Z');
const LOCAL_ORIGIN = 'http://localhost:5173';
const DAY = 24 * 60 * 60 * 1000;

interface Harness {
  app: FastifyInstance;
  store: FakeAuthStore;
}

function logger() {
  return createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
}

async function harness(store = new FakeAuthStore()): Promise<Harness> {
  const app = buildApp({
    config: createTestConfig({
      auth: createTestAuthConfig({ appOrigin: LOCAL_ORIGIN }),
    }),
    logger: logger(),
    serviceStore: store as unknown as ServiceStore,
    now: () => NOW,
  });
  await app.ready();
  return { app, store };
}

function seedSession(store: FakeAuthStore, user: User, secret: string): UserSession {
  return store.addSession(user.id, digestSessionSecret(secret), {
    id: '00000000-0000-4000-8000-000000000010',
    createdAt: NOW,
    lastActivityAt: NOW,
    idleExpiresAt: new Date(NOW.getTime() + 7 * DAY),
    absoluteExpiresAt: new Date(NOW.getTime() + 30 * DAY),
  });
}

function sessionHeaders(secret: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    origin: LOCAL_ORIGIN,
    cookie: `scrapy-session-local=${secret}`,
    'x-csrf-token': csrfProof(secret, 'session'),
    ...extra,
  };
}

function fakeServicePool(): pg.Pool {
  const client = {
    async query() {
      return { rows: [] };
    },
    release() {},
  };
  return {
    async connect() {
      return client;
    },
    async query() {
      return { rows: [] };
    },
  } as unknown as pg.Pool;
}

const refreshStore: RefreshStore = {
  async admit() {
    return { runId: '00000000-0000-4000-8000-000000000001' };
  },
  async recordDispatch() {},
  async getRun() {
    return null;
  },
  async listChains() {
    return [];
  },
};

const catalog: CatalogStore = {
  async withSnapshot(fn) {
    return fn({
      async findBySku() {
        return [];
      },
      async findNameCandidates() {
        return [];
      },
    });
  },
};

test('B31 a session cookie cannot call the data plane and an API key cannot call the console', async () => {
  const store = new FakeAuthStore();
  const user = store.addUser();
  const secret = generateSessionSecret();
  seedSession(store, user, secret);
  const app = buildApp({
    config: createTestConfig({
      auth: createTestAuthConfig({ appOrigin: LOCAL_ORIGIN }),
    }),
    logger: logger(),
    serviceStore: store as unknown as ServiceStore,
    servicePool: fakeServicePool(),
    catalog,
    searchConfig: testSearchConfig,
    refresh: { store: refreshStore },
    now: () => NOW,
  });

  const cookie = { cookie: `scrapy-session-local=${secret}` };
  const search = await app.inject({
    method: 'GET',
    url: '/v1/search?country=IL&queryType=name&q=milk',
    headers: cookie,
  });
  assert.equal(search.statusCode, 401);
  assert.equal(search.json().error.code, 'UNAUTHORIZED');

  const refresh = await app.inject({
    method: 'POST',
    url: '/v1/refreshes',
    headers: cookie,
    payload: { chains: ['carrefour'] },
  });
  assert.equal(refresh.statusCode, 401);
  assert.equal(refresh.json().error.code, 'UNAUTHORIZED');

  const bearer = { authorization: 'Bearer sk_live_abcd1234_not-a-real-secret' };
  for (const url of ['/v1/auth/keys', '/v1/auth/sessions', '/v1/session']) {
    const response = await app.inject({ method: 'GET', url, headers: bearer });
    assert.equal(response.statusCode, 401, url);
    assert.equal(response.json().error.code, 'UNAUTHORIZED');
  }

  await app.close();
});

test('key create, list, revoke, and rotate stay on the owning session', async () => {
  const { app, store } = await harness();
  const owner = store.addUser();
  const other = store.addUser();
  const ownerSecret = generateSessionSecret();
  const otherSecret = generateSessionSecret();
  const ownerSession = seedSession(store, owner, ownerSecret);
  store.addSession(other.id, digestSessionSecret(otherSecret), {
    id: '00000000-0000-4000-8000-000000000011',
    createdAt: NOW,
    lastActivityAt: NOW,
    idleExpiresAt: new Date(NOW.getTime() + 7 * DAY),
    absoluteExpiresAt: new Date(NOW.getTime() + 30 * DAY),
  });
  const expiresAt = new Date(NOW.getTime() + DAY).toISOString();

  const missing = await app.inject({ method: 'GET', url: '/v1/auth/keys' });
  assert.equal(missing.statusCode, 401);
  assert.equal(missing.json().error.code, 'UNAUTHORIZED');

  const bearer = await app.inject({
    method: 'POST',
    url: '/v1/auth/keys',
    headers: {
      authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'content-type': 'application/json',
      origin: LOCAL_ORIGIN,
    },
    payload: { key_type: 'live' },
  });
  assert.equal(bearer.statusCode, 401);
  assert.equal(bearer.json().error.code, 'UNAUTHORIZED');

  const noProof = await app.inject({
    method: 'POST',
    url: '/v1/auth/keys',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: `scrapy-session-local=${ownerSecret}`,
      'content-type': 'application/json',
    },
    payload: { key_type: 'live' },
  });
  assert.equal(noProof.statusCode, 403);
  assert.equal(noProof.json().error.code, 'FORBIDDEN');

  const badType = await app.inject({
    method: 'POST',
    url: '/v1/auth/keys',
    headers: { ...sessionHeaders(ownerSecret), 'content-type': 'application/json' },
    payload: { key_type: 'admin' },
  });
  assert.equal(badType.statusCode, 400);
  assert.equal(badType.json().error.code, 'INVALID_KEY_TYPE');

  const past = await app.inject({
    method: 'POST',
    url: '/v1/auth/keys',
    headers: { ...sessionHeaders(ownerSecret), 'content-type': 'application/json' },
    payload: { key_type: 'live', expires_at: new Date(NOW.getTime() - DAY).toISOString() },
  });
  assert.equal(past.statusCode, 400);
  assert.equal(past.json().error.code, 'INVALID_EXPIRES_AT');

  const created = await app.inject({
    method: 'POST',
    url: '/v1/auth/keys',
    headers: {
      ...sessionHeaders(ownerSecret, { 'x-session-id': ownerSession.id }),
      'content-type': 'application/json',
    },
    payload: { key_type: 'test', expires_at: expiresAt },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.headers['cache-control'], 'no-store');
  assert.equal(created.headers['set-cookie'], undefined);
  const createdBody = created.json();
  assert.equal(createdBody.key_type, 'test');
  assert.equal(createdBody.is_active, true);
  assert.equal(createdBody.expires_at, expiresAt);
  assert.match(createdBody.plaintext, /^sk_test_[a-z0-9]{8}_[A-Za-z0-9_-]+$/);
  assert.equal(createdBody.plaintext.endsWith(createdBody.key_last4), true);
  assert.equal(JSON.stringify(store.apiKeys).includes(createdBody.plaintext), false);
  assert.equal(store.apiKeys[0]?.userId, owner.id);

  const second = await app.inject({
    method: 'POST',
    url: '/v1/auth/keys',
    headers: { ...sessionHeaders(ownerSecret), 'content-type': 'application/json' },
    payload: { key_type: 'live' },
  });
  assert.equal(second.statusCode, 201);
  const third = await app.inject({
    method: 'POST',
    url: '/v1/auth/keys',
    headers: { ...sessionHeaders(ownerSecret), 'content-type': 'application/json' },
    payload: { key_type: 'live' },
  });
  assert.equal(third.statusCode, 201);

  const page = await app.inject({
    method: 'GET',
    url: '/v1/auth/keys?limit=1&offset=1',
    headers: { cookie: `scrapy-session-local=${ownerSecret}` },
  });
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers['cache-control'], 'no-store');
  const pageBody = page.json();
  assert.equal(pageBody.total, 3);
  assert.equal(pageBody.limit, 1);
  assert.equal(pageBody.offset, 1);
  assert.equal(pageBody.keys.length, 1);
  assert.equal(pageBody.keys[0].key_id, second.json().key_id);
  assert.equal(Object.hasOwn(pageBody.keys[0], 'plaintext'), false);
  assert.equal(Object.hasOwn(pageBody.keys[0], 'key_hash'), false);

  const otherList = await app.inject({
    method: 'GET',
    url: '/v1/auth/keys',
    headers: { cookie: `scrapy-session-local=${otherSecret}` },
  });
  assert.equal(otherList.statusCode, 200);
  assert.deepEqual(otherList.json().keys, []);

  const foreign = await app.inject({
    method: 'POST',
    url: `/v1/auth/keys/${createdBody.id}/revoke`,
    headers: sessionHeaders(otherSecret),
  });
  assert.equal(foreign.statusCode, 404);
  assert.equal(foreign.json().error.code, 'KEY_NOT_FOUND');
  assert.equal(store.apiKeys.find((key) => key.id === createdBody.id)?.isActive, true);

  const revoked = await app.inject({
    method: 'POST',
    url: `/v1/auth/keys/${createdBody.id}/revoke`,
    headers: sessionHeaders(ownerSecret),
  });
  assert.equal(revoked.statusCode, 204);
  assert.equal(revoked.body, '');
  assert.equal(store.apiKeys.find((key) => key.id === createdBody.id)?.isActive, false);

  const again = await app.inject({
    method: 'POST',
    url: `/v1/auth/keys/${createdBody.id}/revoke`,
    headers: sessionHeaders(ownerSecret),
  });
  assert.equal(again.statusCode, 204);

  const rotatedForeign = await app.inject({
    method: 'POST',
    url: `/v1/auth/keys/${second.json().id}/rotate`,
    headers: sessionHeaders(otherSecret),
  });
  assert.equal(rotatedForeign.statusCode, 404);
  assert.equal(store.apiKeys.find((key) => key.id === second.json().id)?.isActive, true);

  const rotated = await app.inject({
    method: 'POST',
    url: `/v1/auth/keys/${second.json().id}/rotate`,
    headers: sessionHeaders(ownerSecret),
  });
  assert.equal(rotated.statusCode, 201);
  const rotatedBody = rotated.json();
  assert.equal(rotatedBody.key_type, 'live');
  assert.equal(rotatedBody.expires_at, null);
  assert.notEqual(rotatedBody.key_id, second.json().key_id);
  assert.match(rotatedBody.plaintext, /^sk_live_[a-z0-9]{8}_[A-Za-z0-9_-]+$/);
  assert.equal(store.apiKeys.find((key) => key.id === second.json().id)?.isActive, false);
  assert.equal(store.apiKeys.find((key) => key.id === rotatedBody.id)?.isActive, true);
  assert.equal(JSON.stringify(store.apiKeys).includes(rotatedBody.plaintext), false);

  await app.close();
});

test('key creation stores trimmed metadata and exposes it in create and list views', async () => {
  const { app, store } = await harness();
  const owner = store.addUser();
  const secret = generateSessionSecret();
  seedSession(store, owner, secret);
  const headers = { ...sessionHeaders(secret), 'content-type': 'application/json' };
  const emoji = '\u{1F600}';

  const labelled = await app.inject({
    method: 'POST',
    url: '/v1/auth/keys',
    headers,
    payload: {
      key_type: 'live',
      label: `  ${emoji.repeat(80)}  `,
      description: '  Used by the checkout service  ',
    },
  });
  assert.equal(labelled.statusCode, 201);
  const labelledBody = labelled.json();
  assert.equal(labelledBody.label, emoji.repeat(80));
  assert.equal(labelledBody.description, 'Used by the checkout service');
  assert.match(labelledBody.plaintext, /^sk_live_[a-z0-9]{8}_[A-Za-z0-9_-]+$/);
  assert.equal(Object.hasOwn(labelledBody, 'key_hash'), false);

  const blank = await app.inject({
    method: 'POST',
    url: '/v1/auth/keys',
    headers,
    payload: { key_type: 'test', label: '   ', description: '' },
  });
  assert.equal(blank.statusCode, 201);
  assert.equal(blank.json().label, null);
  assert.equal(blank.json().description, null);

  const explicitNull = await app.inject({
    method: 'POST',
    url: '/v1/auth/keys',
    headers,
    payload: { key_type: 'test', label: null, description: null },
  });
  assert.equal(explicitNull.statusCode, 201);
  assert.equal(explicitNull.json().label, null);
  assert.equal(explicitNull.json().description, null);

  const omitted = await app.inject({
    method: 'POST',
    url: '/v1/auth/keys',
    headers,
    payload: { key_type: 'test' },
  });
  assert.equal(omitted.statusCode, 201);
  assert.equal(omitted.json().label, null);
  assert.equal(omitted.json().description, null);

  const stored = store.apiKeys.find((key) => key.id === labelledBody.id);
  assert.equal(stored?.label, emoji.repeat(80));
  assert.equal(stored?.description, 'Used by the checkout service');

  const list = await app.inject({
    method: 'GET',
    url: '/v1/auth/keys',
    headers: { cookie: `scrapy-session-local=${secret}` },
  });
  assert.equal(list.statusCode, 200);
  const listed = list.json().keys.find((key: { id: string }) => key.id === labelledBody.id);
  assert.equal(listed.label, emoji.repeat(80));
  assert.equal(listed.description, 'Used by the checkout service');
  for (const key of list.json().keys) {
    assert.equal(Object.hasOwn(key, 'plaintext'), false);
    assert.equal(Object.hasOwn(key, 'key_hash'), false);
    assert.equal(Object.hasOwn(key, 'label'), true);
    assert.equal(Object.hasOwn(key, 'description'), true);
  }

  await app.close();
});

test('key creation rejects invalid or oversized metadata without creating a key', async () => {
  const { app, store } = await harness();
  const owner = store.addUser();
  const secret = generateSessionSecret();
  seedSession(store, owner, secret);
  const headers = { ...sessionHeaders(secret), 'content-type': 'application/json' };
  const emoji = '\u{1F600}';

  const cases: Array<{ payload: Record<string, unknown>; path: string }> = [
    { payload: { key_type: 'live', label: 'a'.repeat(81) }, path: 'label' },
    { payload: { key_type: 'live', label: emoji.repeat(81) }, path: 'label' },
    { payload: { key_type: 'live', label: 7 }, path: 'label' },
    { payload: { key_type: 'live', label: ['x'] }, path: 'label' },
    { payload: { key_type: 'live', description: 'd'.repeat(501) }, path: 'description' },
    { payload: { key_type: 'live', description: emoji.repeat(501) }, path: 'description' },
    { payload: { key_type: 'live', description: false }, path: 'description' },
    { payload: { key_type: 'live', description: { text: 'x' } }, path: 'description' },
  ];

  for (const { payload, path } of cases) {
    const response = await app.inject({ method: 'POST', url: '/v1/auth/keys', headers, payload });
    assert.equal(response.statusCode, 400, JSON.stringify(payload).slice(0, 60));
    const body = response.json();
    assert.equal(body.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(body.error.details, [{ path }]);
  }
  assert.equal(store.apiKeys.length, 0);

  const atLimit = await app.inject({
    method: 'POST',
    url: '/v1/auth/keys',
    headers,
    payload: { key_type: 'live', label: 'a'.repeat(80), description: 'd'.repeat(500) },
  });
  assert.equal(atLimit.statusCode, 201);
  assert.equal(store.apiKeys.length, 1);

  await app.close();
});