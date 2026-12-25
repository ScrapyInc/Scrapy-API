import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AppConfig } from '../../src/config.ts';
import { dispatchWorkflow } from '../../src/refresh/dispatch.ts';
import { createTestConfig } from '../fixtures/config.ts';

function config(): AppConfig {
  return createTestConfig({
    logLevel: 'info',
    githubRepository: 'osherz80/Scrapy-API',
    githubWorkflowId: 'refresh.yml',
    githubRef: 'refs/heads/main',
    githubToken: 'token-value-not-logged-here',
  });
}

test('dispatch treats HTTP success, HTTP rejection, and network failure differently', async () => {
  const acknowledged = await dispatchWorkflow(config(), 'run-1', () =>
    Promise.resolve(new Response(null, { status: 204 })),
  );
  const rejected = await dispatchWorkflow(config(), 'run-1', () =>
    Promise.resolve(new Response('missing', { status: 404 })),
  );
  const uncertain = await dispatchWorkflow(config(), 'run-1', () =>
    Promise.reject(new Error('timeout')),
  );
  assert.equal(acknowledged, 'acknowledged');
  assert.equal(rejected, 'rejected');
  assert.equal(uncertain, 'uncertain');
});
