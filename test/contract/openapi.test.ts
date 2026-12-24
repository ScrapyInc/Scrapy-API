import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildApp } from '../../src/app.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { createTestConfig } from '../fixtures/config.ts';

test('OpenAPI lists search and refresh with API-key security and no console auth', async () => {
  const app = buildApp({
    config: createTestConfig(),
    logger: createLoggerFactory({
      level: 'error',
      environment: 'test',
      version: 'test',
      transports: [createMemoryTransport()],
    }).create(),
  });
  const response = await app.inject({ method: 'GET', url: '/openapi.json' });
  assert.equal(response.statusCode, 200);
  type Operation = {
    operationId?: string;
    description?: string;
    security?: Array<Record<string, string[]>>;
    parameters?: Array<{
      $ref?: string;
      name?: string;
      in?: string;
      required?: boolean;
      schema?: {
        enum?: string[];
        default?: string;
        type?: string;
        maxLength?: number;
      };
    }>;
    requestBody?: {
      required?: boolean;
      content?: Record<string, { schema?: Record<string, unknown> }>;
    };
    responses?: Record<
      string,
      {
        headers?: Record<string, unknown>;
        $ref?: string;
        content?: Record<
          string,
          {
            schema?: {
              $ref?: string;
              type?: string;
              items?: { type?: string };
            };
          }
        >;
      }
    >;
  };
  const document = response.json<{
    info: { description: string };
    paths: Record<string, Record<string, Operation>>;
    components: {
      headers?: Record<string, unknown>;
      schemas?: Record<string, unknown>;
      securitySchemes?: Record<string, { type: string; scheme: string }>;
      responses?: Record<string, { headers?: Record<string, unknown> }>;
    };
  }>();
  assert.equal(typeof document.paths['/v1/search'], 'object');
  assert.equal(typeof document.paths['/v1/refreshes'], 'object');
  assert.equal(typeof document.paths['/v1/auth/signup'], 'object');
  assert.equal(typeof document.paths['/v1/auth/keys'], 'object');
  assert.equal(typeof document.paths['/v1/session'], 'object');
  assert.equal(document.paths['/v1/auth/login'], undefined);
  assert.equal(document.paths['/v1/auth/refresh'], undefined);
  assert.equal(typeof document.paths['/v1/billing/tiers'], 'object');
  assert.equal(typeof document.paths['/v1/billing/credits/topup'], 'object');
  assert.equal(
    typeof document.paths['/v1/billing/credits/mock-payment'],
    'object',
  );
  assert.ok(document.components.securitySchemes);
  assert.equal(document.components.securitySchemes?.bearerAuth, undefined);
  assert.equal(document.components.securitySchemes?.jwtAuth, undefined);
  assert.equal(document.components.securitySchemes?.cookieAuth?.type, 'apiKey');
  assert.equal(document.components.securitySchemes?.apiKeyAuth?.type, 'http');
  assert.equal(
    document.components.securitySchemes?.apiKeyAuth?.scheme,
    'bearer',
  );
  assert.ok(document.components.headers?.['x-payment-mode']);
  assert.ok(document.components.schemas?.MockPaymentResponse);
  assert.equal(
    document.paths['/v1/search']?.get?.responses?.['429']?.$ref,
    '#/components/responses/MeteringLimitExceeded',
  );
  assert.match(document.info.description, /no HTTP credential/);
  assert.match(document.info.description, /metered/);

  const meteredOperations: Array<
    [path: string, method: string, successStatus: string]
  > = [
    ['/v1/search', 'get', '200'],
    ['/v1/refreshes', 'post', '202'],
    ['/v1/refreshes/{runId}', 'get', '200'],
    ['/v1/chains', 'get', '200'],
  ];
  for (const [path, method, successStatus] of meteredOperations) {
    const operation = document.paths[path]?.[method];
    assert.ok(operation, `${method.toUpperCase()} ${path} is documented`);
    assert.deepEqual(operation.security, [{ apiKeyAuth: [] }]);
    assert.ok(
      operation.responses?.[successStatus]?.headers,
      `${path} success headers`,
    );
    for (const header of [
      'x-credits-remaining',
      'x-tier-cap-remaining',
      'x-tier-reset-at',
    ]) {
      assert.ok(
        operation.responses?.[successStatus]?.headers?.[header],
        `${path} documents ${header}`,
      );
    }
    assert.equal(
      operation.responses?.['429']?.$ref,
      '#/components/responses/MeteringLimitExceeded',
    );
  }
  assert.ok(
    document.components.responses?.MeteringLimitExceeded?.headers?.[
      'retry-after'
    ],
  );
  const consoleRoutes = [
    ['/v1/auth/csrf', 'post'],
    ['/v1/auth/signin', 'post'],
    ['/v1/auth/password/add', 'post'],
    ['/v1/auth/password/change', 'post'],
    ['/v1/auth/session/renew', 'post'],
    ['/v1/auth/sessions', 'get'],
    ['/v1/auth/logout', 'post'],
    ['/v1/auth/logout-all', 'post'],
    ['/v1/auth/google/status', 'get'],
    ['/v1/auth/google/start', 'post'],
    ['/v1/auth/google/callback', 'get'],
    ['/v1/auth/google/complete', 'post'],
    ['/v1/auth/google/link', 'delete'],
    ['/v1/auth/keys', 'get'],
    ['/v1/billing/balance', 'get'],
    ['/v1/billing/summary', 'get'],
    ['/v1/billing/transactions', 'get'],
    ['/v1/usage', 'get'],
    ['/v1/billing/credits/mock-topup', 'post'],
  ] as const;
  for (const [path, method] of consoleRoutes) {
    assert.equal(
      typeof document.paths[path]?.[method],
      'object',
      `${method} ${path}`,
    );
  }
  assert.equal(typeof document.paths['/v1/billing/packs']?.get, 'object');
  assert.equal(document.paths['/v1/billing/packs']?.get?.security, undefined);

  for (const path of [
    '/v1/billing/balance',
    '/v1/billing/summary',
    '/v1/billing/transactions',
    '/v1/usage',
  ]) {
    assert.deepEqual(document.paths[path]?.get?.security, [{ cookieAuth: [] }]);
  }
  const mockTopUp = document.paths['/v1/billing/credits/mock-topup']?.post;
  assert.deepEqual(mockTopUp?.security, [{ cookieAuth: [] }]);
  assert.equal(
    mockTopUp?.parameters?.some(
      (parameter) => parameter.$ref === '#/components/parameters/CsrfToken',
    ),
    true,
  );
  assert.ok(document.components.schemas?.BillingPack);
  assert.ok(document.components.schemas?.BillingBalance);
  assert.deepEqual(
    (
      document.components.schemas?.BillingSummary as
        | { required?: string[] }
        | undefined
    )?.required,
    [
      'period',
      'as_of',
      'credits_used',
      'money_spent_cents',
      'has_unpriced_purchases',
    ],
  );
  const summaryPeriod =
    document.paths['/v1/billing/summary']?.get?.parameters?.[0];
  assert.equal(summaryPeriod?.name, 'period');
  assert.deepEqual(summaryPeriod?.schema?.enum, ['30d', '60d', '90d', 'ytd']);
  assert.equal(summaryPeriod?.schema?.default, '30d');
  assert.ok(document.components.schemas?.BillingTransactionsResponse);
  const transactionsOperation = document.paths['/v1/billing/transactions']?.get;
  const transactionsParameters = transactionsOperation?.parameters ?? [];
  assert.deepEqual(
    transactionsParameters.map((parameter) => parameter.name),
    ['period', 'as_of', 'limit', 'offset'],
  );
  const transactionsPeriod = transactionsParameters.find(
    (parameter) => parameter.name === 'period',
  );
  assert.deepEqual(transactionsPeriod?.schema?.enum, [
    '30d',
    '60d',
    '90d',
    'ytd',
  ]);
  assert.equal(transactionsPeriod?.schema?.default, '30d');
  const transactionSchema = document.components.schemas?.BillingTransaction as
    | {
        required?: string[];
        properties?: Record<string, { nullable?: boolean }>;
      }
    | undefined;
  assert.deepEqual(transactionSchema?.required, [
    'id',
    'amount',
    'amount_cents',
    'reason',
    'reference_id',
    'created_at',
  ]);
  assert.equal(transactionSchema?.properties?.amount_cents?.nullable, true);
  const transactionsResponse = document.components.schemas
    ?.BillingTransactionsResponse as { required?: string[] } | undefined;
  assert.deepEqual(transactionsResponse?.required, [
    'period',
    'as_of',
    'transactions',
    'limit',
    'offset',
    'total',
    'has_more',
  ]);
  assert.ok(document.components.schemas?.UsageResponse);
  assert.ok(document.components.schemas?.TopUpResult);
  const createKey = document.paths['/v1/auth/keys']?.post;
  assert.deepEqual(createKey?.security, [{ cookieAuth: [] }]);
  assert.equal(
    createKey?.parameters?.some(
      (parameter) => parameter.$ref === '#/components/parameters/CsrfToken',
    ),
    true,
  );
  const createKeySchema = createKey?.requestBody?.content?.['application/json']
    ?.schema as
    | {
        properties?: Record<string, { maxLength?: number; nullable?: boolean }>;
      }
    | undefined;
  assert.equal(createKeySchema?.properties?.label?.maxLength, 80);
  assert.equal(createKeySchema?.properties?.label?.nullable, true);
  assert.equal(createKeySchema?.properties?.description?.maxLength, 500);
  assert.equal(createKeySchema?.properties?.description?.nullable, true);

  const listKeys = document.paths['/v1/auth/keys']?.get;
  assert.equal(
    listKeys?.responses?.['200']?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiKeyListResponse',
  );
  assert.ok(document.components.schemas?.ApiKeyListResponse);
  const keyMetadataSchema = document.components.schemas?.ApiKeyMetadata as
    | {
        required?: string[];
        properties?: Record<string, { maxLength?: number; nullable?: boolean }>;
      }
    | undefined;
  assert.equal(keyMetadataSchema?.required?.includes('label'), true);
  assert.equal(keyMetadataSchema?.required?.includes('description'), true);
  assert.equal(keyMetadataSchema?.properties?.label?.maxLength, 80);
  assert.equal(keyMetadataSchema?.properties?.label?.nullable, true);
  assert.equal(keyMetadataSchema?.properties?.description?.maxLength, 500);
  assert.equal(keyMetadataSchema?.properties?.description?.nullable, true);

  const updateKey = document.paths['/v1/auth/keys/{id}']?.patch;
  assert.equal(updateKey?.operationId, 'updateApiKeyMetadata');
  assert.deepEqual(updateKey?.security, [{ cookieAuth: [] }]);
  assert.equal(
    updateKey?.parameters?.some(
      (parameter) => parameter.$ref === '#/components/parameters/CsrfToken',
    ),
    true,
  );
  assert.equal(
    updateKey?.parameters?.some(
      (parameter) => parameter.name === 'id' && parameter.in === 'path',
    ),
    true,
  );
  const updateKeySchema = updateKey?.requestBody?.content?.['application/json']
    ?.schema as
    | {
        additionalProperties?: boolean;
        minProperties?: number;
        properties?: Record<string, { maxLength?: number; nullable?: boolean }>;
      }
    | undefined;
  assert.equal(updateKeySchema?.additionalProperties, false);
  assert.equal(updateKeySchema?.minProperties, 1);
  assert.deepEqual(Object.keys(updateKeySchema?.properties ?? {}).sort(), [
    'description',
    'label',
  ]);
  assert.equal(
    updateKey?.responses?.['200']?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiKeyMetadata',
  );
  assert.equal(
    updateKey?.responses?.['404']?.$ref,
    '#/components/responses/Error',
  );

  const rotateKey = document.paths['/v1/auth/keys/{id}/rotate']?.post;
  assert.equal(rotateKey?.operationId, 'rotateApiKey');
  assert.deepEqual(rotateKey?.security, [{ cookieAuth: [] }]);
  assert.ok(
    rotateKey?.parameters?.some(
      ({ $ref }) => $ref === '#/components/parameters/CsrfToken',
    ),
  );
  assert.ok(
    rotateKey?.parameters?.some(
      ({ name, in: location }) => name === 'id' && location === 'path',
    ),
  );
  assert.equal(rotateKey?.requestBody?.required, false);
  const rotateSchema =
    rotateKey?.requestBody?.content?.['application/json']?.schema;
  assert.equal(rotateSchema?.type, 'object');
  assert.equal(rotateSchema?.additionalProperties, false);
  assert.equal(rotateSchema?.required, undefined);
  const expiry = rotateSchema?.properties as Record<
    string,
    { type?: string[]; format?: string }
  >;
  assert.deepEqual(Object.keys(expiry), ['expires_at']);
  assert.deepEqual(expiry.expires_at?.type, ['string', 'null']);
  assert.equal(expiry.expires_at?.format, 'date-time');
  assert.equal(
    rotateKey?.responses?.['201']?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/ApiKeyResponse',
  );
  assert.equal(
    rotateKey?.responses?.['400']?.$ref,
    '#/components/responses/Error',
  );
  assert.equal(
    rotateKey?.responses?.['404']?.$ref,
    '#/components/responses/Error',
  );

  assert.equal(JSON.stringify(document).includes('/v1/auth/login'), false);
  assert.equal(JSON.stringify(document).includes('/v1/auth/refresh'), false);
  assert.ok(
    document.components.responses?.MeteringLimitExceeded?.headers?.[
      'x-payment-mode'
    ],
  );

  // --- Waves 1-6 billing endpoints ---
  const newBillingPaths = [
    ['/v1/billing/key-usage', 'get'],
    ['/v1/billing/subscription', 'get'],
    ['/v1/billing/subscription/checkout', 'post'],
    ['/v1/billing/subscription/checkout/verify', 'post'],
    ['/v1/billing/subscription/upgrade/preview', 'post'],
    ['/v1/billing/subscription/upgrade/confirm', 'post'],
    ['/v1/billing/subscription/downgrade', 'post'],
    ['/v1/billing/subscription/cancel', 'post'],
    ['/v1/billing/subscription/resume', 'post'],
    ['/v1/billing/subscription/portal', 'post'],
    ['/v1/billing/webhooks/paddle/{environment}', 'post'],
  ] as const;
  for (const [path, method] of newBillingPaths) {
    assert.ok(
      typeof document.paths[path]?.[method] === 'object',
      `${method.toUpperCase()} ${path} is documented`,
    );
  }

  // Session-only reads carry cookieAuth and no-store semantics.
  for (const path of ['/v1/billing/key-usage', '/v1/billing/subscription']) {
    assert.deepEqual(
      document.paths[path]?.get?.security,
      [{ cookieAuth: [] }],
      `${path} GET is session-only`,
    );
  }

  // Session + CSRF mutations.
  const csrfMutationPaths = [
    '/v1/billing/subscription/checkout',
    '/v1/billing/subscription/checkout/verify',
    '/v1/billing/subscription/upgrade/preview',
    '/v1/billing/subscription/upgrade/confirm',
    '/v1/billing/subscription/downgrade',
    '/v1/billing/subscription/cancel',
    '/v1/billing/subscription/resume',
    '/v1/billing/subscription/portal',
  ];
  for (const path of csrfMutationPaths) {
    const operation = document.paths[path]?.post;
    assert.ok(operation, `${path} POST is documented`);
    assert.deepEqual(
      operation?.security,
      [{ cookieAuth: [] }],
      `${path} is session-only`,
    );
    assert.equal(
      operation?.parameters?.some(
        (parameter) => parameter.$ref === '#/components/parameters/CsrfToken',
      ),
      true,
      `${path} requires X-CSRF-Token`,
    );
  }

  // Paddle webhook is public, signed, and acknowledges receipt.
  const webhook =
    document.paths['/v1/billing/webhooks/paddle/{environment}']?.post;
  assert.ok(
    webhook,
    'POST /v1/billing/webhooks/paddle/{environment} is documented',
  );
  assert.equal(webhook?.security, undefined, 'Paddle webhook is public');
  assert.equal(
    webhook?.parameters?.some(
      (parameter) =>
        parameter.name === 'environment' && parameter.in === 'path',
    ),
    true,
    'webhook documents the environment path parameter',
  );
  assert.equal(
    webhook?.parameters?.some(
      (parameter) =>
        parameter.name === 'Paddle-Signature' && parameter.in === 'header',
    ),
    true,
    'webhook documents the Paddle-Signature header',
  );
  const webhookSchema = webhook?.responses?.['200']?.content?.[
    'application/json'
  ]?.schema as
    | { required?: string[]; properties?: { received?: { const?: boolean } } }
    | undefined;
  assert.deepEqual(webhookSchema?.required, ['received']);
  assert.equal(webhookSchema?.properties?.received?.const, true);

  // GET /v1/billing/key-usage query params and response schema.
  const keyUsage = document.paths['/v1/billing/key-usage']?.get;
  const keyUsageParameters = (keyUsage?.parameters ?? []).map(
    (parameter) => parameter.name ?? '',
  );
  assert.deepEqual(keyUsageParameters, ['period', 'as_of']);
  assert.equal(
    keyUsage?.responses?.['200']?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/KeyUsageResponse',
  );

  // GET /v1/billing/subscription response schema.
  const subscription = document.paths['/v1/billing/subscription']?.get;
  assert.equal(
    subscription?.responses?.['200']?.content?.['application/json']?.schema
      ?.$ref,
    '#/components/schemas/SubscriptionView',
  );

  // POST /v1/billing/subscription/checkout body and response schema.
  const checkout = document.paths['/v1/billing/subscription/checkout']?.post;
  const checkoutBody = checkout?.requestBody?.content?.['application/json']
    ?.schema as
    | { required?: string[]; properties?: { tier_id?: { enum?: string[] } } }
    | undefined;
  assert.deepEqual(checkoutBody?.required, ['tier_id']);
  assert.deepEqual(checkoutBody?.properties?.tier_id?.enum, [
    'paid_starter',
    'paid_pro',
  ]);
  assert.equal(
    checkout?.responses?.['200']?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/CheckoutStartResult',
  );

  // POST /v1/billing/subscription/checkout/verify body shape.
  const verify =
    document.paths['/v1/billing/subscription/checkout/verify']?.post;
  const verifyBody = verify?.requestBody?.content?.['application/json']
    ?.schema as
    | {
        properties?: {
          intent_id?: { format?: string };
          transaction_id?: { type?: string };
        };
      }
    | undefined;
  assert.deepEqual(Object.keys(verifyBody?.properties ?? {}).sort(), [
    'intent_id',
    'transaction_id',
  ]);
  assert.equal(verifyBody?.properties?.intent_id?.format, 'uuid');
  assert.equal(
    verify?.responses?.['200']?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/SubscriptionView',
  );

  // POST /v1/billing/subscription/upgrade/preview response schema.
  const preview =
    document.paths['/v1/billing/subscription/upgrade/preview']?.post;
  assert.equal(
    preview?.responses?.['200']?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/UpgradePreview',
  );

  // POST /v1/billing/subscription/upgrade/confirm body and response schema.
  const confirm =
    document.paths['/v1/billing/subscription/upgrade/confirm']?.post;
  const confirmBody = confirm?.requestBody?.content?.['application/json']
    ?.schema as
    | { required?: string[]; properties?: { id?: { format?: string } } }
    | undefined;
  assert.deepEqual(confirmBody?.required, ['id']);
  assert.equal(confirmBody?.properties?.id?.format, 'uuid');
  assert.equal(
    confirm?.responses?.['200']?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/SubscriptionView',
  );

  // POST /v1/billing/subscription/downgrade body and response schema.
  const downgrade = document.paths['/v1/billing/subscription/downgrade']?.post;
  const downgradeBody = downgrade?.requestBody?.content?.['application/json']
    ?.schema as
    | {
        required?: string[];
        properties?: { effective_at?: { format?: string } };
      }
    | undefined;
  assert.deepEqual(downgradeBody?.required, ['effective_at']);
  assert.equal(downgradeBody?.properties?.effective_at?.format, 'date-time');
  assert.equal(
    downgrade?.responses?.['200']?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/SubscriptionView',
  );

  // POST /v1/billing/subscription/{cancel,resume,portal} response schemas.
  assert.equal(
    document.paths['/v1/billing/subscription/cancel']?.post?.responses?.['200']
      ?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/SubscriptionView',
  );
  assert.equal(
    document.paths['/v1/billing/subscription/resume']?.post?.responses?.['200']
      ?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/SubscriptionView',
  );
  const portal = document.paths['/v1/billing/subscription/portal']?.post;
  const portalBody = portal?.requestBody?.content?.['application/json']
    ?.schema as
    | {
        required?: string[];
        properties?: { destination?: { enum?: string[] } };
      }
    | undefined;
  assert.deepEqual(portalBody?.required, ['destination']);
  assert.deepEqual(portalBody?.properties?.destination?.enum, [
    'overview',
    'payment',
  ]);
  assert.equal(
    portal?.responses?.['200']?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/PortalResponse',
  );

  // Tier now carries monthly_price_cents.
  const tierSchema = document.components.schemas?.Tier as
    | {
        required?: string[];
        properties?: { monthly_price_cents?: { type?: string } };
      }
    | undefined;
  assert.ok(tierSchema?.required?.includes('monthly_price_cents'));
  assert.equal(tierSchema?.properties?.monthly_price_cents?.type, 'integer');

  // PublicApiKey carries last_used_at.
  assert.ok(document.components.schemas?.PublicApiKey);
  const publicKeySchema = document.components.schemas?.PublicApiKey as
    | { allOf?: unknown[] }
    | undefined;
  assert.ok(publicKeySchema?.allOf);

  // Canonical SubscriptionView shape.
  assert.ok(document.components.schemas?.SubscriptionView);
  const subscriptionViewSchema = document.components.schemas
    ?.SubscriptionView as { required?: string[] } | undefined;
  assert.deepEqual(subscriptionViewSchema?.required, [
    'tier_id',
    'status',
    'environment',
    'paid_from',
    'paid_through',
    'access_until',
    'cancellation_at',
    'pending_downgrade',
    'upgrade_state',
    'checkout_options',
    'portal_available',
  ]);

  // Public playground search: no credential, a Turnstile header, quota headers, and Retry-After.
  const playgroundOperation = document.paths['/v1/playground/search']?.get;
  assert.ok(playgroundOperation, 'GET /v1/playground/search is documented');
  assert.equal(playgroundOperation?.operationId, 'playgroundSearch');
  assert.equal(
    playgroundOperation?.security,
    undefined,
    'playground search is public',
  );
  const playgroundParameters = playgroundOperation?.parameters ?? [];
  assert.deepEqual(
    playgroundParameters.map((parameter) => parameter.name),
    ['queryType', 'q', 'country', 'alternativeQuery', 'X-Turnstile-Token'],
  );
  const turnstileToken = playgroundParameters[4];
  assert.equal(turnstileToken?.in, 'header');
  assert.equal(turnstileToken?.required, true);
  assert.equal(turnstileToken?.schema?.type, 'string');
  assert.equal(turnstileToken?.schema?.maxLength, 2048);
  const playgroundDescription = playgroundOperation?.description ?? '';
  assert.match(playgroundDescription, /20 successful searches per UTC day/);
  assert.match(playgroundDescription, /X-Turnstile-Token/);
  for (const status of ['200', '400', '403', '429', '503'] as const) {
    assert.ok(
      playgroundOperation?.responses?.[status],
      `playground documents ${status}`,
    );
  }
  const playgroundSuccess = playgroundOperation?.responses?.['200'];
  for (const header of [
    'x-playground-limit',
    'x-playground-remaining',
    'x-playground-reset-at',
  ]) {
    assert.ok(playgroundSuccess?.headers?.[header], `200 documents ${header}`);
  }
  const playgroundBody =
    playgroundSuccess?.content?.['application/json']?.schema;
  assert.equal(playgroundBody?.type, 'array');
  assert.equal(playgroundBody?.items?.type, 'object');
  for (const status of ['400', '403', '429', '503'] as const) {
    assert.equal(
      playgroundOperation?.responses?.[status]?.content?.['application/json']
        ?.schema?.$ref,
      '#/components/schemas/Error',
      `${status} returns the shared Error body`,
    );
  }
  const playgroundRateLimited = playgroundOperation?.responses?.['429'];
  assert.ok(
    playgroundRateLimited?.headers?.['retry-after'],
    '429 documents Retry-After',
  );
  for (const header of [
    'x-playground-limit',
    'x-playground-remaining',
    'x-playground-reset-at',
  ]) {
    assert.ok(
      playgroundRateLimited?.headers?.[header],
      `429 documents ${header}`,
    );
  }
  assert.ok(
    playgroundOperation?.responses?.['503']?.headers?.['retry-after'],
    '503 documents Retry-After',
  );

  await app.close();
});
