import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../../src/app.ts';
import { verifyPassword } from '../../../src/auth/password.ts';
import type { RedisInstance } from '../../../src/db/redis.ts';
import type {
  PreAuthContext,
  ResolvedSession,
  ServiceStore,
  SignupOutcome,
  SignupPasswordInput,
  User,
  UserSession,
} from '../../../src/db/service/types.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import { createTestAuthConfig, createTestConfig } from '../../fixtures/config.ts';

const NOW = new Date('2026-12-09T10:00:00.000Z');
const LOCAL_ORIGIN = 'http://localhost:5173';
const PROD_ORIGIN = 'https://scrapy-dev.pages.dev';
const PASSWORD = 'correct horse battery';

const OK_REDIS = {
  async eval() {
    return 1;
  },
} as unknown as RedisInstance;

const DENYING_REDIS = {
  async eval() {
    return 0;
  },
} as unknown as RedisInstance;

const BROKEN_REDIS = {
  async eval(): Promise<never> {
    throw new Error('redis is down');
  },
} as unknown as RedisInstance;

class FakeAuthStore {
  readonly users: User[] = [];
  readonly sessions: Array<{ session: UserSession; digest: string }> = [];
  readonly contexts = new Map<string, Date>();
  readonly googleLinked = new Set<string>();
  signupCalls = 0;
  private userCounter = 0;
  private sessionCounter = 0;

  async createPreAuthContext(secretDigest: string, expiresAt: Date): Promise<void> {
    this.contexts.set(secretDigest, expiresAt);
  }

  async findPreAuthContext(secretDigest: string, now: Date): Promise<PreAuthContext | null> {
    const expiresAt = this.contexts.get(secretDigest);
    return expiresAt !== undefined && expiresAt > now ? { secretDigest, expiresAt } : null;
  }

  async consumePreAuthContext(secretDigest: string, now: Date): Promise<boolean> {
    if ((await this.findPreAuthContext(secretDigest, now)) === null) return false;
    this.contexts.delete(secretDigest);
    return true;
  }

  async hasGoogleIdentity(userId: string): Promise<boolean> {
    return this.googleLinked.has(userId);
  }

  async resolveSession(secretDigest: string, now: Date): Promise<ResolvedSession | null> {
    const found = this.sessions.find((entry) => entry.digest === secretDigest);
    if (found === undefined) return null;
    const { session } = found;
    const user = this.users.find((candidate) => candidate.id === session.userId);
    if (user === undefined) return null;
    if (session.revokedAt !== null) return null;
    if (session.idleExpiresAt <= now || session.absoluteExpiresAt <= now) return null;
    if (session.securityVersion !== user.securityVersion) return null;
    return { user, session };
  }

  async signupWithPassword(input: SignupPasswordInput): Promise<SignupOutcome> {
    this.signupCalls += 1;
    if (this.users.some((user) => user.email === input.email)) {
      return { outcome: 'email_conflict' };
    }
    if (input.contextDigest !== null) {
      const expiresAt = this.contexts.get(input.contextDigest);
      if (expiresAt === undefined || expiresAt <= input.now) {
        return { outcome: 'context_changed' };
      }
    }

    this.userCounter += 1;
    const user: User = {
      id: `user-${this.userCounter}`,
      email: input.email,
      tierId: 'free',
      passwordHash: input.passwordHash,
      securityVersion: 0,
      googleLinkRevision: 0,
      fullName: input.fullName,
      avatarUrl: null,
      createdAt: input.now,
      updatedAt: input.now,
    };
    this.users.push(user);
    if (input.contextDigest !== null) this.contexts.delete(input.contextDigest);

    this.sessionCounter += 1;
    const session: UserSession = {
      id: `session-${this.sessionCounter}`,
      userId: user.id,
      securityVersion: user.securityVersion,
      signInMethod: 'password',
      createdAt: input.now,
      lastActivityAt: input.now,
      idleExpiresAt: input.idleExpiresAt,
      absoluteExpiresAt: input.absoluteExpiresAt,
      revokedAt: null,
      revocationReason: null,
      deviceLabel: input.deviceLabel,
    };
    this.sessions.push({ session, digest: input.secretDigest });
    return { outcome: 'created', user, session };
  }
}

interface Harness {
  app: FastifyInstance;
  store: FakeAuthStore;
}

async function harness(options: {
  origin?: string;
  redis?: RedisInstance;
  store?: FakeAuthStore;
} = {}): Promise<Harness> {
  const origin = options.origin ?? LOCAL_ORIGIN;
  const store = options.store ?? new FakeAuthStore();
  const app = buildApp({
    config: createTestConfig({
      auth: createTestAuthConfig({ appOrigin: origin }),
    }),
    logger: createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create(),
    serviceStore: store as unknown as ServiceStore,
    redis: options.redis ?? OK_REDIS,
    now: () => NOW,
  });
  await app.ready();
  return { app, store };
}

interface Binding {
  cookie: string;
  token: string;
}

async function bootstrap(app: FastifyInstance, origin = LOCAL_ORIGIN): Promise<Binding> {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/auth/csrf',
    headers: { origin },
  });
  assert.equal(response.statusCode, 200);
  const cookie = String(response.headers['set-cookie']).split(';')[0]!;
  return { cookie, token: response.json().token };
}

function signup(
  app: FastifyInstance,
  binding: Binding,
  body: unknown,
  options: { origin?: string; headers?: Record<string, string> } = {}
) {
  return app.inject({
    method: 'POST',
    url: '/v1/auth/signup',
    headers: {
      origin: options.origin ?? LOCAL_ORIGIN,
      cookie: binding.cookie,
      'content-type': 'application/json',
      'x-csrf-token': binding.token,
      ...options.headers,
    },
    payload: body as Record<string, unknown>,
  });
}

function sessionCookieValue(response: { headers: Record<string, unknown> }): string {
  const raw = String(response.headers['set-cookie']);
  const match = /(?:__Host-)?scrapy-session(?:-local)?=([A-Za-z0-9_-]{43})/.exec(raw);
  assert.ok(match, raw);
  return match[1]!;
}

test('signup normalizes email, hashes Argon2id, and issues a password session', async () => {
  const { app, store } = await harness({ origin: PROD_ORIGIN });
  const binding = await bootstrap(app, PROD_ORIGIN);

  const response = await signup(
    app,
    binding,
    {
      email: '  User@Example.COM  ',
      password: PASSWORD,
      fullName: '  Ada Lovelace  ',
    },
    { origin: PROD_ORIGIN }
  );

  assert.equal(response.statusCode, 201);
  assert.deepEqual(response.json(), {
    user: {
      id: 'user-1',
      email: 'user@example.com',
      tier: 'free',
      fullName: 'Ada Lovelace',
      avatarUrl: null,
    },
  });
  assert.equal(store.users.length, 1);
  assert.equal(store.users[0]?.email, 'user@example.com');
  assert.match(store.users[0]?.passwordHash ?? '', /^\$argon2id\$v=19\$m=19456,t=3,p=1\$/);
  assert.equal(await verifyPassword(PASSWORD, store.users[0]?.passwordHash), true);
  assert.equal(await verifyPassword(`${PASSWORD}!`, store.users[0]?.passwordHash), false);
  assert.equal(store.sessions.length, 1);
  assert.equal(store.sessions[0]?.session.signInMethod, 'password');
  assert.equal(store.contexts.size, 0);

  const cookies = String(response.headers['set-cookie']);
  assert.match(cookies, /__Host-scrapy-session=[A-Za-z0-9_-]{43}/);
  assert.match(cookies, /__Host-scrapy-context=;/);
  assert.match(cookies, /HttpOnly/);
  assert.match(cookies, /SameSite=Lax/);
  assert.match(cookies, /Path=\//);
  assert.match(cookies, /Secure/);
  assert.equal(response.headers['cache-control'], 'no-store');

  const enrolled = await app.inject({
    method: 'GET',
    url: '/v1/session',
    headers: { cookie: `__Host-scrapy-session=${sessionCookieValue(response)}` },
  });
  assert.equal(enrolled.statusCode, 200);
  assert.equal(enrolled.json().user.email, 'user@example.com');

  await app.close();
});

test('a duplicate email is 409 CONFLICT and creates no second session', async () => {
  const { app, store } = await harness();

  const first = await bootstrap(app);
  const created = await signup(app, first, {
    email: 'taken@example.com',
    password: PASSWORD,
  });
  assert.equal(created.statusCode, 201);

  const second = await bootstrap(app);
  const duplicate = await signup(app, second, {
    email: 'TAKEN@example.com',
    password: PASSWORD,
  });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.json().error.code, 'CONFLICT');
  assert.equal(duplicate.json().error.message, 'Email is already registered');
  assert.equal(duplicate.headers['set-cookie'], undefined);
  assert.equal(store.users.length, 1);
  assert.equal(store.sessions.length, 1);
  // The loser's browser context is left untouched.
  assert.equal(store.contexts.size, 1);

  await app.close();
});

test('signup validation rejects bad fields before the store is touched', async () => {
  const { app, store } = await harness();
  const binding = await bootstrap(app);

  const invalidBodies: Array<Record<string, unknown>> = [
    { email: 'not-an-email', password: PASSWORD },
    { email: 'dev@example.com', password: 'short1234' },
    { email: 'dev@example.com', password: 'a'.repeat(129) },
    { email: 'dev@example.com', password: PASSWORD, fullName: '<script>' },
    { email: 'dev@example.com', password: PASSWORD, fullName: ' '.repeat(3) },
    { email: 'dev@example.com', password: PASSWORD, fullName: 'a'.repeat(121) },
  ];
  for (const body of invalidBodies) {
    const response = await signup(app, binding, body);
    assert.equal(response.statusCode, 400, JSON.stringify(body));
    assert.equal(response.json().error.code, 'VALIDATION_ERROR');
    assert.ok(Array.isArray(response.json().error.details));
  }

  const plainText = await app.inject({
    method: 'POST',
    url: '/v1/auth/signup',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: binding.cookie,
      'content-type': 'text/plain',
      'x-csrf-token': binding.token,
    },
    payload: JSON.stringify({ email: 'dev@example.com', password: PASSWORD }),
  });
  assert.equal(plainText.statusCode, 415);
  assert.equal(plainText.json().error.code, 'UNSUPPORTED_MEDIA_TYPE');

  const latin1 = await app.inject({
    method: 'POST',
    url: '/v1/auth/signup',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: binding.cookie,
      'content-type': 'application/json; charset=iso-8859-1',
      'x-csrf-token': binding.token,
    },
    payload: JSON.stringify({ email: 'dev@example.com', password: PASSWORD }),
  });
  assert.equal(latin1.statusCode, 415);
  assert.equal(latin1.json().error.code, 'UNSUPPORTED_MEDIA_TYPE');

  const compressed = await app.inject({
    method: 'POST',
    url: '/v1/auth/signup',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: binding.cookie,
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'x-csrf-token': binding.token,
    },
    payload: JSON.stringify({ email: 'dev@example.com', password: PASSWORD }),
  });
  assert.equal(compressed.statusCode, 415);
  assert.equal(compressed.json().error.code, 'UNSUPPORTED_MEDIA_TYPE');

  const huge = await app.inject({
    method: 'POST',
    url: '/v1/auth/signup',
    headers: {
      origin: LOCAL_ORIGIN,
      cookie: binding.cookie,
      'content-type': 'application/json',
      'x-csrf-token': binding.token,
    },
    payload: JSON.stringify({ email: 'dev@example.com', password: 'a'.repeat(40_000) }),
  });
  assert.equal(huge.statusCode, 413);
  assert.equal(huge.json().error.code, 'PAYLOAD_TOO_LARGE');

  assert.equal(store.signupCalls, 0);

  for (const [index, password] of ['a'.repeat(10), 'b'.repeat(128)].entries()) {
    const fresh = await bootstrap(app);
    const accepted = await signup(app, fresh, {
      email: `dev-${index}@example.com`,
      password,
    });
    assert.equal(accepted.statusCode, 201, `password length ${password.length}`);
  }

  await app.close();
});

test('a missing, forged, or expired browser context is rejected before hashing', async () => {
  const { app, store } = await harness();
  const binding = await bootstrap(app);

  const noContext = await app.inject({
    method: 'POST',
    url: '/v1/auth/signup',
    headers: {
      origin: LOCAL_ORIGIN,
      'content-type': 'application/json',
      'x-csrf-token': binding.token,
    },
    payload: { email: 'dev@example.com', password: PASSWORD },
  });
  assert.equal(noContext.statusCode, 403);
  assert.equal(noContext.json().error.message, 'Browser context expired');

  const wrongProof = await signup(app, { ...binding, token: 'z'.repeat(43) }, {
    email: 'dev@example.com',
    password: PASSWORD,
  });
  assert.equal(wrongProof.statusCode, 403);
  assert.equal(wrongProof.json().error.message, 'Invalid CSRF proof');

  const foreignOrigin = await signup(
    app,
    binding,
    { email: 'dev@example.com', password: PASSWORD },
    { origin: 'https://evil.example' }
  );
  assert.equal(foreignOrigin.statusCode, 403);
  assert.equal(foreignOrigin.json().error.message, 'Origin not allowed');

  assert.equal(store.signupCalls, 0);

  await app.close();
});

test('credential writes fail closed when Redis is unavailable or over budget', async () => {
  for (const [redis, status, code] of [
    [BROKEN_REDIS, 503, 'SERVICE_UNAVAILABLE'],
    [DENYING_REDIS, 429, 'RATE_LIMIT_EXCEEDED'],
  ] as const) {
    const { app, store } = await harness({ redis });
    const binding = await bootstrap(app);
    const response = await signup(app, binding, {
      email: 'dev@example.com',
      password: PASSWORD,
    });
    assert.equal(response.statusCode, status);
    assert.equal(response.json().error.code, code);
    assert.equal(store.signupCalls, 0);
    assert.equal(store.users.length, 0);
    await app.close();
  }
});

test('two concurrent signups with one context have one winner', async () => {
  const { app, store } = await harness();
  const binding = await bootstrap(app);

  const body = { email: 'race@example.com', password: PASSWORD };
  const responses = await Promise.all([signup(app, binding, body), signup(app, binding, body)]);
  const statuses = responses.map((response) => response.statusCode).sort();
  assert.deepEqual(statuses, [201, 409]);
  assert.equal(store.users.length, 1);
  assert.equal(store.sessions.length, 1);
  assert.equal(store.contexts.size, 0);

  const loser = responses.find((response) => response.statusCode === 409);
  assert.ok(loser);
  assert.ok(['CONFLICT', 'AUTH_CONTEXT_CHANGED'].includes(loser.json().error.code));

  await app.close();
});

test('signup while authenticated uses the session proof and keeps the old session', async () => {
  const { app, store } = await harness();

  const first = await bootstrap(app);
  const created = await signup(app, first, {
    email: 'first@example.com',
    password: PASSWORD,
  });
  assert.equal(created.statusCode, 201);
  const sessionCookie = `scrapy-session-local=${sessionCookieValue(created)}`;

  const proofResponse = await app.inject({
    method: 'POST',
    url: '/v1/auth/csrf',
    headers: { origin: LOCAL_ORIGIN, cookie: sessionCookie },
  });
  assert.equal(proofResponse.statusCode, 200);

  const second = await signup(
    app,
    { cookie: sessionCookie, token: proofResponse.json().token },
    { email: 'second@example.com', password: PASSWORD }
  );
  assert.equal(second.statusCode, 201);
  assert.equal(second.json().user.email, 'second@example.com');
  assert.equal(store.users.length, 2);
  assert.equal(store.sessions.length, 2);

  const oldSession = await app.inject({
    method: 'GET',
    url: '/v1/session',
    headers: { cookie: sessionCookie },
  });
  assert.equal(oldSession.statusCode, 200);
  assert.equal(oldSession.json().user.email, 'first@example.com');

  await app.close();
});
