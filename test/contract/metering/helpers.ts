import type { FastifyInstance } from 'fastify';
import type pg from 'pg';

import { buildApp } from '../../../src/app.ts';
import type { AppConfig } from '../../../src/config.ts';
import type { CatalogStore } from '../../../src/db/catalog.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';
import { testSearchConfig } from '../../fixtures/search-config.ts';
import {
  createStubRedis,
  type TestAppRedis,
} from '../../helpers/store-stubs.ts';
import {
  cleanupBillingTestData,
  createDeveloper,
  createTestConfig,
  createTestServicePool,
  loadEnvFile,
  readBalance,
  readTransactions,
  type TestDeveloper,
} from '../billing/helpers.ts';

export const EMAIL_PREFIX = 'metering-test-';
export const TIER_PREFIX = 'metering_test_';

export interface MeteringHarness {
  app: FastifyInstance;
  servicePool: pg.Pool;
  redis: TestAppRedis;
  config: AppConfig;
  createUser(): Promise<TestDeveloper>;
  createTier(options: {
    dailySearchCap: number | null;
    monthlySearchCap?: number | null;
    creditPerSearch: number;
  }): Promise<string>;
  assignTier(userId: string, tierId: string): Promise<void>;
  setBalance(userId: string, balance: number): Promise<void>;
  balanceOf(userId: string): Promise<number | null>;
  transactionsOf(
    userId: string,
  ): Promise<
    Array<{ amount: number; reason: string; referenceId: string | null }>
  >;
  cleanup(): Promise<void>;
  close(): Promise<void>;
}

function createRedis(): TestAppRedis {
  const values = new Map<string, string>();
  type Command = {
    cmd: 'incr' | 'decr' | 'get' | 'expire';
    key: string;
    seconds?: number;
  };
  let commands: Command[] = [];

  const pipeline: ReturnType<TestAppRedis['pipeline']> = {
    incr(key: string) {
      commands.push({ cmd: 'incr', key });
      return pipeline;
    },
    decr(key: string) {
      commands.push({ cmd: 'decr', key });
      return pipeline;
    },
    get(key: string) {
      commands.push({ cmd: 'get', key });
      return pipeline;
    },
    expire(key: string, seconds: number) {
      commands.push({ cmd: 'expire', key, seconds });
      return pipeline;
    },
    exec() {
      const results: Array<[null, number | string | null]> = [];
      for (const command of commands) {
        if (command.cmd === 'incr') {
          const next = Number(values.get(command.key) ?? '0') + 1;
          values.set(command.key, String(next));
          results.push([null, next]);
        } else if (command.cmd === 'decr') {
          const next = Number(values.get(command.key) ?? '0') - 1;
          values.set(command.key, String(next));
          results.push([null, next]);
        } else if (command.cmd === 'get') {
          results.push([null, values.get(command.key) ?? null]);
        } else {
          results.push([null, 1]);
        }
      }
      commands = [];
      return Promise.resolve(results);
    },
  };

  return createStubRedis({
    pipeline: () => pipeline,
  });
}

const catalog: CatalogStore = {
  withSnapshot(fn) {
    return fn({
      findBySku: () => Promise.resolve([]),
      findNameCandidates: () => Promise.resolve([]),
    });
  },
};

let userCounter = 0;
let tierCounter = 0;

export function createHarness(): Promise<MeteringHarness> {
  process.env.API_KEY_PEPPER ??= 'test-pepper-32-characters-minimum-length';
  loadEnvFile();

  const config = createTestConfig();
  const servicePool = createTestServicePool(config);
  const redis = createRedis();
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();

  const app = buildApp({
    config,
    logger,
    catalog,
    searchConfig: testSearchConfig,
    servicePool,
    redis,
    metering: { servicePool, redis, logger },
  });

  return Promise.resolve({
    app,
    servicePool,
    redis,
    config,
    createUser() {
      userCounter += 1;
      return createDeveloper(
        servicePool,
        `${EMAIL_PREFIX}${process.pid}-${userCounter}@example.com`,
      );
    },
    async createTier(options) {
      tierCounter += 1;
      const id = `${TIER_PREFIX}${process.pid}_${tierCounter}`;
      await servicePool.query(
        `INSERT INTO tiers (id, name, daily_search_cap, monthly_search_cap, credit_per_search)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET
           daily_search_cap = EXCLUDED.daily_search_cap,
           monthly_search_cap = EXCLUDED.monthly_search_cap,
           credit_per_search = EXCLUDED.credit_per_search`,
        [
          id,
          `Test ${id}`,
          options.dailySearchCap,
          options.monthlySearchCap ?? null,
          options.creditPerSearch,
        ],
      );
      return id;
    },
    async assignTier(userId, tierId) {
      await servicePool.query(
        'UPDATE users SET tier_id = $1, updated_at = now() WHERE id = $2',
        [tierId, userId],
      );
    },
    async setBalance(userId, balance) {
      await servicePool.query(
        `INSERT INTO credit_balances (user_id, balance, updated_at) VALUES ($1, $2, now())
         ON CONFLICT (user_id) DO UPDATE SET balance = EXCLUDED.balance, updated_at = now()`,
        [userId, balance],
      );
    },
    balanceOf: (userId) => readBalance(servicePool, userId),
    transactionsOf: (userId) => readTransactions(servicePool, userId),
    async cleanup() {
      await cleanupBillingTestData(servicePool, EMAIL_PREFIX);
      await servicePool.query('DELETE FROM tiers WHERE id LIKE $1', [
        `${TIER_PREFIX}%`,
      ]);
    },
    async close() {
      await app.close();
      await servicePool.end();
    },
  });
}
