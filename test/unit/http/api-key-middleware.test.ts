import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';

import { hashSecret } from '../../../src/auth/api-keys.ts';
import { createApiKeyMiddleware } from '../../../src/http/api-key-middleware.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';

const PEPPER = 'test-pepper-32-characters-minimum-length';
const SECRET = 'unit-test-secret';
const KEY_ID = 'abcd1234';

process.env.API_KEY_PEPPER = PEPPER;

function fakePool(tierId: string): pg.Pool {
  const client = {
    async query(sql: string) {
      const query = sql.replace(/\s+/g, ' ');
      if (query.includes('FROM api_keys WHERE key_id')) {
        return {
          rows: [{
            id: '00000000-0000-4000-8000-000000000001',
            user_id: '00000000-0000-4000-8000-000000000002',
            key_id: KEY_ID,
            key_type: 'live',
            key_last4: SECRET.slice(-4),
            key_hash: hashSecret(SECRET),
            is_active: true,
            revoked_at: null,
            expires_at: null,
            created_at: new Date(),
            allowed_ips: null,
            allowed_origins: null,
            restriction_mode: 'none',
          }],
        };
      }
      if (query.includes('FROM users WHERE id')) {
        return {
          rows: [{
            id: '00000000-0000-4000-8000-000000000002',
            email: 'developer@example.com',
            tier_id: tierId,
            password_hash: 'hash',
            security_version: 0,
            google_link_revision: 0,
            full_name: null,
            avatar_url: null,
            created_at: new Date(),
            updated_at: new Date(),
          }],
        };
      }
      return { rows: [] };
    },
    release() {},
  };
  return {
    async connect() { return client; },
    async query(sql: string) { return client.query(sql); },
  } as unknown as pg.Pool;
}

function requestFor(): FastifyRequest {
  return {
    headers: { authorization: `Bearer sk_live_${KEY_ID}_${SECRET}` },
  } as FastifyRequest;
}

test('API key middleware attaches the user persisted tier', async () => {
  const middleware = createApiKeyMiddleware(
    fakePool('paid_starter'),
    createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create()
  );
  const request = requestFor();

  await middleware(request, {} as FastifyReply);

  assert.equal(request.apiKeyUser?.tier, 'paid_starter');
});
