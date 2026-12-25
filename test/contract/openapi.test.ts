import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';

import { buildApp } from '../../src/app.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { createTestConfig } from '../fixtures/config.ts';
import { must, readJson } from '../helpers/assert.ts';

interface SchemaObject {
  $ref?: string;
  type?: string | string[];
  format?: string;
  enum?: Array<string | number | null>;
  default?: string | number;
  maxLength?: number;
  nullable?: boolean;
  const?: boolean | string;
  required?: string[];
  additionalProperties?: boolean;
  minProperties?: number;
  properties?: { [key: string]: SchemaObject | undefined };
  allOf?: unknown[];
  items?: SchemaObject;
}

const SchemaObjectSchema: z.ZodType<SchemaObject> = z.lazy(() =>
  z.object({
    $ref: z.string().optional(),
    type: z.union([z.string(), z.array(z.string())]).optional(),
    format: z.string().optional(),
    enum: z.array(z.union([z.string(), z.number(), z.null()])).optional(),
    default: z.union([z.string(), z.number()]).optional(),
    maxLength: z.number().optional(),
    nullable: z.boolean().optional(),
    const: z.union([z.boolean(), z.string()]).optional(),
    required: z.array(z.string()).optional(),
    additionalProperties: z.boolean().optional(),
    minProperties: z.number().optional(),
    properties: z.record(z.string(), SchemaObjectSchema).optional(),
    allOf: z.array(z.unknown()).optional(),
    items: SchemaObjectSchema.optional(),
  }),
);

const ParameterSchema = z.object({
  $ref: z.string().optional(),
  name: z.string().optional(),
  in: z.string().optional(),
  required: z.boolean().optional(),
  schema: SchemaObjectSchema.optional(),
});

const ResponseObjectSchema = z.object({
  $ref: z.string().optional(),
  headers: z.record(z.string(), z.unknown()).optional(),
  content: z
    .record(z.string(), z.object({ schema: SchemaObjectSchema.optional() }))
    .optional(),
});

const OperationSchema = z.object({
  operationId: z.string().optional(),
  description: z.string().optional(),
  security: z.array(z.record(z.string(), z.array(z.string()))).optional(),
  parameters: z.array(ParameterSchema).optional(),
  requestBody: z
    .object({
      required: z.boolean().optional(),
      content: z
        .record(z.string(), z.object({ schema: SchemaObjectSchema.optional() }))
        .optional(),
    })
    .optional(),
  responses: z.record(z.string(), ResponseObjectSchema).optional(),
});

const OpenApiDocumentSchema = z.object({
  info: z.object({ description: z.string() }),
  paths: z.record(z.string(), z.record(z.string(), OperationSchema)),
  components: z.object({
    headers: z.record(z.string(), z.unknown()).optional(),
    schemas: z.record(z.string(), SchemaObjectSchema).optional(),
    securitySchemes: z
      .record(
        z.string(),
        z.object({ type: z.string(), scheme: z.string().optional() }),
      )
      .optional(),
    responses: z.record(z.string(), ResponseObjectSchema).optional(),
  }),
});

type Dict<T> = Partial<Record<string, T>>;

function opt<T>(record: Dict<T> | undefined, key: string): T | undefined {
  return record === undefined ? undefined : record[key];
}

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
  const document = readJson(response, OpenApiDocumentSchema);
  const paths: Dict<Dict<z.infer<typeof OperationSchema>>> = document.paths;
  const schemas: Dict<SchemaObject> | undefined = document.components.schemas;
  const securitySchemes: Dict<{ type: string; scheme?: string }> | undefined =
    document.components.securitySchemes;
  const headers: Dict<unknown> | undefined = document.components.headers;
  const responses: Dict<z.infer<typeof ResponseObjectSchema>> | undefined =
    document.components.responses;

  assert.equal(typeof opt(paths, '/v1/search'), 'object');
  assert.equal(typeof opt(paths, '/v1/refreshes'), 'object');
  assert.equal(typeof opt(paths, '/v1/auth/signup'), 'object');
  assert.equal(typeof opt(paths, '/v1/auth/keys'), 'object');
  assert.equal(typeof opt(paths, '/v1/session'), 'object');
  assert.equal(opt(paths, '/v1/auth/login'), undefined);
  assert.equal(opt(paths, '/v1/auth/refresh'), undefined);
  assert.equal(typeof opt(paths, '/v1/billing/tiers'), 'object');
  assert.equal(typeof opt(paths, '/v1/billing/credits/topup'), 'object');
  assert.equal(typeof opt(paths, '/v1/billing/credits/mock-payment'), 'object');
  assert.ok(securitySchemes);
  assert.equal(opt(securitySchemes, 'bearerAuth'), undefined);
  assert.equal(opt(securitySchemes, 'jwtAuth'), undefined);
  assert.equal(opt(securitySchemes, 'cookieAuth')?.type, 'apiKey');
  assert.equal(opt(securitySchemes, 'apiKeyAuth')?.type, 'http');
  assert.equal(opt(securitySchemes, 'apiKeyAuth')?.scheme, 'bearer');
  assert.ok(opt(headers, 'x-payment-mode'));
  assert.ok(opt(schemas, 'MockPaymentResponse'));
  assert.equal(
    opt(opt(opt(paths, '/v1/search'), 'get')?.responses, '429')?.$ref,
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
    const operation = opt(opt(paths, path), method);
    assert.ok(operation, `${method.toUpperCase()} ${path} is documented`);
    assert.deepEqual(operation.security, [{ apiKeyAuth: [] }]);
    const successHeaders: Dict<unknown> | undefined = opt(
      operation.responses,
      successStatus,
    )?.headers;
    assert.ok(successHeaders, `${path} success headers`);
    for (const header of [
      'x-credits-remaining',
      'x-tier-cap-remaining',
      'x-tier-reset-at',
    ]) {
      assert.ok(opt(successHeaders, header), `${path} documents ${header}`);
    }
    assert.equal(
      opt(operation.responses, '429')?.$ref,
      '#/components/responses/MeteringLimitExceeded',
    );
  }
  assert.ok(
    opt(opt(responses, 'MeteringLimitExceeded')?.headers, 'retry-after'),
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
      typeof opt(opt(paths, path), method),
      'object',
      `${method} ${path}`,
    );
  }
  const packsGet = opt(opt(paths, '/v1/billing/packs'), 'get');
  assert.equal(typeof packsGet, 'object');
  assert.equal(packsGet?.security, undefined);

  for (const path of [
    '/v1/billing/balance',
    '/v1/billing/summary',
    '/v1/billing/transactions',
    '/v1/usage',
  ]) {
    assert.deepEqual(opt(opt(paths, path), 'get')?.security, [
      { cookieAuth: [] },
    ]);
  }
  const mockTopUp = opt(opt(paths, '/v1/billing/credits/mock-topup'), 'post');
  assert.deepEqual(mockTopUp?.security, [{ cookieAuth: [] }]);
  assert.equal(
    mockTopUp.parameters?.some(
      (parameter) => parameter.$ref === '#/components/parameters/CsrfToken',
    ),
    true,
  );
  assert.ok(opt(schemas, 'BillingPack'));
  assert.ok(opt(schemas, 'BillingBalance'));
  assert.deepEqual(opt(schemas, 'BillingSummary')?.required, [
    'period',
    'as_of',
    'credits_used',
    'money_spent_cents',
    'has_unpriced_purchases',
  ]);
  const summaryPeriod = opt(opt(paths, '/v1/billing/summary'), 'get')
    ?.parameters?.[0];
  assert.equal(summaryPeriod?.name, 'period');
  assert.deepEqual(summaryPeriod.schema?.enum, ['30d', '60d', '90d', 'ytd']);
  assert.equal(summaryPeriod.schema.default, '30d');
  assert.ok(opt(schemas, 'BillingTransactionsResponse'));
  const transactionsOperation = opt(
    opt(paths, '/v1/billing/transactions'),
    'get',
  );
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
  assert.equal(transactionsPeriod.schema.default, '30d');
  const transactionSchema = opt(schemas, 'BillingTransaction');
  assert.deepEqual(transactionSchema?.required, [
    'id',
    'amount',
    'amount_cents',
    'reason',
    'reference_id',
    'created_at',
  ]);
  const amountCentsProp = opt(transactionSchema.properties, 'amount_cents');
  assert.equal(amountCentsProp?.nullable, true);
  assert.deepEqual(opt(schemas, 'BillingTransactionsResponse')?.required, [
    'period',
    'as_of',
    'transactions',
    'limit',
    'offset',
    'total',
    'has_more',
  ]);
  assert.ok(opt(schemas, 'UsageResponse'));
  assert.ok(opt(schemas, 'TopUpResult'));
  const createKey = opt(opt(paths, '/v1/auth/keys'), 'post');
  assert.deepEqual(createKey?.security, [{ cookieAuth: [] }]);
  assert.equal(
    createKey.parameters?.some(
      (parameter) => parameter.$ref === '#/components/parameters/CsrfToken',
    ),
    true,
  );
  const createKeySchema = opt(
    createKey.requestBody?.content,
    'application/json',
  )?.schema;
  assert.equal(opt(createKeySchema?.properties, 'label')?.maxLength, 80);
  assert.equal(opt(createKeySchema?.properties, 'label')?.nullable, true);
  assert.equal(opt(createKeySchema?.properties, 'description')?.maxLength, 500);
  assert.equal(opt(createKeySchema?.properties, 'description')?.nullable, true);

  const listKeys = opt(opt(paths, '/v1/auth/keys'), 'get');
  assert.equal(
    opt(opt(listKeys?.responses, '200')?.content, 'application/json')?.schema
      ?.$ref,
    '#/components/schemas/ApiKeyListResponse',
  );
  assert.ok(opt(schemas, 'ApiKeyListResponse'));
  const keyMetadataSchema = opt(schemas, 'ApiKeyMetadata');
  assert.equal(keyMetadataSchema?.required?.includes('label'), true);
  assert.equal(keyMetadataSchema.required.includes('description'), true);
  assert.equal(opt(keyMetadataSchema.properties, 'label')?.maxLength, 80);
  assert.equal(opt(keyMetadataSchema.properties, 'label')?.nullable, true);
  const descriptionProp = opt(keyMetadataSchema.properties, 'description');
  assert.equal(descriptionProp?.maxLength, 500);
  assert.equal(descriptionProp.nullable, true);

  const updateKey = opt(opt(paths, '/v1/auth/keys/{id}'), 'patch');
  assert.equal(updateKey?.operationId, 'updateApiKeyMetadata');
  assert.deepEqual(updateKey.security, [{ cookieAuth: [] }]);
  assert.equal(
    updateKey.parameters?.some(
      (parameter) => parameter.$ref === '#/components/parameters/CsrfToken',
    ),
    true,
  );
  assert.equal(
    updateKey.parameters.some(
      (parameter) => parameter.name === 'id' && parameter.in === 'path',
    ),
    true,
  );
  const updateKeySchema = opt(
    updateKey.requestBody?.content,
    'application/json',
  )?.schema;
  assert.equal(updateKeySchema?.additionalProperties, false);
  assert.equal(updateKeySchema.minProperties, 1);
  assert.deepEqual(Object.keys(updateKeySchema.properties ?? {}).sort(), [
    'description',
    'label',
  ]);
  assert.equal(
    opt(opt(updateKey.responses, '200')?.content, 'application/json')?.schema
      ?.$ref,
    '#/components/schemas/ApiKeyMetadata',
  );
  assert.equal(
    opt(updateKey.responses, '404')?.$ref,
    '#/components/responses/Error',
  );

  const rotateKey = opt(opt(paths, '/v1/auth/keys/{id}/rotate'), 'post');
  assert.equal(rotateKey?.operationId, 'rotateApiKey');
  assert.deepEqual(rotateKey.security, [{ cookieAuth: [] }]);
  const rotateParams = must(
    rotateKey.parameters,
    'expected rotateKey parameters',
  );
  assert.ok(
    rotateParams.some(
      ({ $ref }) => $ref === '#/components/parameters/CsrfToken',
    ),
  );
  assert.ok(
    rotateParams.some(
      ({ name, in: location }) => name === 'id' && location === 'path',
    ),
  );
  assert.equal(rotateKey.requestBody?.required, false);
  const rotateSchema = opt(
    rotateKey.requestBody.content,
    'application/json',
  )?.schema;
  assert.equal(rotateSchema?.type, 'object');
  assert.equal(rotateSchema.additionalProperties, false);
  assert.equal(rotateSchema.required, undefined);
  const expiry = must(
    rotateSchema.properties,
    'expected rotateSchema properties',
  );
  assert.deepEqual(Object.keys(expiry), ['expires_at']);
  assert.deepEqual(opt(expiry, 'expires_at')?.type, ['string', 'null']);
  assert.equal(opt(expiry, 'expires_at')?.format, 'date-time');
  assert.equal(
    opt(opt(rotateKey.responses, '201')?.content, 'application/json')?.schema
      ?.$ref,
    '#/components/schemas/ApiKeyResponse',
  );
  assert.equal(
    opt(rotateKey.responses, '400')?.$ref,
    '#/components/responses/Error',
  );
  assert.equal(
    opt(rotateKey.responses, '404')?.$ref,
    '#/components/responses/Error',
  );

  assert.equal(JSON.stringify(document).includes('/v1/auth/login'), false);
  assert.equal(JSON.stringify(document).includes('/v1/auth/refresh'), false);
  assert.ok(
    opt(opt(responses, 'MeteringLimitExceeded')?.headers, 'x-payment-mode'),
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
      typeof opt(opt(paths, path), method) === 'object',
      `${method.toUpperCase()} ${path} is documented`,
    );
  }

  for (const path of ['/v1/billing/key-usage', '/v1/billing/subscription']) {
    assert.deepEqual(
      opt(opt(paths, path), 'get')?.security,
      [{ cookieAuth: [] }],
      `${path} GET is session-only`,
    );
  }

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
    const operation = opt(opt(paths, path), 'post');
    assert.ok(operation, `${path} POST is documented`);
    assert.deepEqual(
      operation.security,
      [{ cookieAuth: [] }],
      `${path} is session-only`,
    );
    assert.equal(
      operation.parameters?.some(
        (parameter) => parameter.$ref === '#/components/parameters/CsrfToken',
      ),
      true,
      `${path} requires X-CSRF-Token`,
    );
  }

  const webhook = opt(
    opt(paths, '/v1/billing/webhooks/paddle/{environment}'),
    'post',
  );
  assert.ok(
    webhook,
    'POST /v1/billing/webhooks/paddle/{environment} is documented',
  );
  assert.equal(webhook.security, undefined, 'Paddle webhook is public');
  assert.equal(
    webhook.parameters?.some(
      (parameter) =>
        parameter.name === 'environment' && parameter.in === 'path',
    ),
    true,
    'webhook documents the environment path parameter',
  );
  assert.equal(
    webhook.parameters.some(
      (parameter) =>
        parameter.name === 'Paddle-Signature' && parameter.in === 'header',
    ),
    true,
    'webhook documents the Paddle-Signature header',
  );
  const webhookSchema = opt(
    opt(webhook.responses, '200')?.content,
    'application/json',
  )?.schema;
  assert.deepEqual(webhookSchema?.required, ['received']);
  assert.equal(opt(webhookSchema.properties, 'received')?.const, true);

  const keyUsage = opt(opt(paths, '/v1/billing/key-usage'), 'get');
  const keyUsageParameters = (keyUsage?.parameters ?? []).map(
    (parameter) => parameter.name ?? '',
  );
  assert.deepEqual(keyUsageParameters, ['period', 'as_of']);
  assert.equal(
    opt(opt(keyUsage?.responses, '200')?.content, 'application/json')?.schema
      ?.$ref,
    '#/components/schemas/KeyUsageResponse',
  );

  const subscription = opt(opt(paths, '/v1/billing/subscription'), 'get');
  assert.equal(
    opt(opt(subscription?.responses, '200')?.content, 'application/json')
      ?.schema?.$ref,
    '#/components/schemas/SubscriptionView',
  );

  const checkout = opt(opt(paths, '/v1/billing/subscription/checkout'), 'post');
  const checkoutBody = opt(
    checkout?.requestBody?.content,
    'application/json',
  )?.schema;
  assert.deepEqual(checkoutBody?.required, ['tier_id']);
  assert.deepEqual(opt(checkoutBody.properties, 'tier_id')?.enum, [
    'paid_starter',
    'paid_pro',
  ]);
  assert.equal(
    opt(opt(checkout?.responses, '200')?.content, 'application/json')?.schema
      ?.$ref,
    '#/components/schemas/CheckoutStartResult',
  );

  const verify = opt(
    opt(paths, '/v1/billing/subscription/checkout/verify'),
    'post',
  );
  const verifyBody = opt(
    verify?.requestBody?.content,
    'application/json',
  )?.schema;
  assert.deepEqual(Object.keys(verifyBody?.properties ?? {}).sort(), [
    'intent_id',
    'transaction_id',
  ]);
  assert.equal(opt(verifyBody?.properties, 'intent_id')?.format, 'uuid');
  assert.equal(
    opt(opt(verify?.responses, '200')?.content, 'application/json')?.schema
      ?.$ref,
    '#/components/schemas/SubscriptionView',
  );

  const preview = opt(
    opt(paths, '/v1/billing/subscription/upgrade/preview'),
    'post',
  );
  assert.equal(
    opt(opt(preview?.responses, '200')?.content, 'application/json')?.schema
      ?.$ref,
    '#/components/schemas/UpgradePreview',
  );

  const confirm = opt(
    opt(paths, '/v1/billing/subscription/upgrade/confirm'),
    'post',
  );
  const confirmBody = opt(
    confirm?.requestBody?.content,
    'application/json',
  )?.schema;
  assert.deepEqual(confirmBody?.required, ['id']);
  assert.equal(opt(confirmBody.properties, 'id')?.format, 'uuid');
  assert.equal(
    opt(opt(confirm?.responses, '200')?.content, 'application/json')?.schema
      ?.$ref,
    '#/components/schemas/SubscriptionView',
  );

  const downgrade = opt(
    opt(paths, '/v1/billing/subscription/downgrade'),
    'post',
  );
  const downgradeBody = opt(
    downgrade?.requestBody?.content,
    'application/json',
  )?.schema;
  assert.deepEqual(downgradeBody?.required, ['effective_at']);
  assert.equal(
    opt(downgradeBody.properties, 'effective_at')?.format,
    'date-time',
  );
  const downgradeJson = opt(
    opt(downgrade?.responses, '200')?.content,
    'application/json',
  );
  assert.equal(
    downgradeJson?.schema?.$ref,
    '#/components/schemas/SubscriptionView',
  );

  assert.equal(
    opt(
      opt(
        opt(opt(paths, '/v1/billing/subscription/cancel'), 'post')?.responses,
        '200',
      )?.content,
      'application/json',
    )?.schema?.$ref,
    '#/components/schemas/SubscriptionView',
  );
  assert.equal(
    opt(
      opt(
        opt(opt(paths, '/v1/billing/subscription/resume'), 'post')?.responses,
        '200',
      )?.content,
      'application/json',
    )?.schema?.$ref,
    '#/components/schemas/SubscriptionView',
  );
  const portal = opt(opt(paths, '/v1/billing/subscription/portal'), 'post');
  const portalBody = opt(
    portal?.requestBody?.content,
    'application/json',
  )?.schema;
  assert.deepEqual(portalBody?.required, ['destination']);
  assert.deepEqual(opt(portalBody.properties, 'destination')?.enum, [
    'overview',
    'payment',
  ]);
  assert.equal(
    opt(opt(portal?.responses, '200')?.content, 'application/json')?.schema
      ?.$ref,
    '#/components/schemas/PortalResponse',
  );

  const tierSchema = opt(schemas, 'Tier');
  assert.ok(tierSchema?.required?.includes('monthly_price_cents'));
  const monthlyPriceProp = opt(tierSchema?.properties, 'monthly_price_cents');
  assert.equal(monthlyPriceProp?.type, 'integer');

  const publicKeySchema = opt(schemas, 'PublicApiKey');
  assert.ok(publicKeySchema);
  assert.ok(publicKeySchema.allOf);

  const subscriptionViewSchema = opt(schemas, 'SubscriptionView');
  assert.ok(subscriptionViewSchema);
  assert.deepEqual(subscriptionViewSchema.required, [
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

  const playgroundOperation = opt(opt(paths, '/v1/playground/search'), 'get');
  assert.ok(playgroundOperation, 'GET /v1/playground/search is documented');
  assert.equal(playgroundOperation.operationId, 'playgroundSearch');
  assert.equal(
    playgroundOperation.security,
    undefined,
    'playground search is public',
  );
  const playgroundParameters = playgroundOperation.parameters ?? [];
  assert.deepEqual(
    playgroundParameters.map((parameter) => parameter.name),
    ['queryType', 'q', 'country', 'alternativeQuery', 'X-Turnstile-Token'],
  );
  const turnstileToken = playgroundParameters[4];
  assert.equal(turnstileToken?.in, 'header');
  assert.equal(turnstileToken.required, true);
  assert.equal(turnstileToken.schema?.type, 'string');
  assert.equal(turnstileToken.schema.maxLength, 2048);
  const playgroundDescription = playgroundOperation.description ?? '';
  assert.match(playgroundDescription, /20 successful searches per UTC day/);
  assert.match(playgroundDescription, /X-Turnstile-Token/);
  for (const status of ['200', '400', '403', '429', '503'] as const) {
    assert.ok(
      opt(playgroundOperation.responses, status),
      `playground documents ${status}`,
    );
  }
  const playgroundSuccess = opt(playgroundOperation.responses, '200');
  for (const header of [
    'x-playground-limit',
    'x-playground-remaining',
    'x-playground-reset-at',
  ]) {
    const documentedHeader = opt(playgroundSuccess?.headers, header);
    assert.ok(documentedHeader, `200 documents ${header}`);
  }
  const playgroundBody = opt(
    playgroundSuccess?.content,
    'application/json',
  )?.schema;
  assert.equal(playgroundBody?.type, 'array');
  assert.equal(playgroundBody.items?.type, 'object');
  for (const status of ['400', '403', '429', '503'] as const) {
    assert.equal(
      opt(
        opt(playgroundOperation.responses, status)?.content,
        'application/json',
      )?.schema?.$ref,
      '#/components/schemas/Error',
      `${status} returns the shared Error body`,
    );
  }
  const playgroundRateLimited = opt(playgroundOperation.responses, '429');
  assert.ok(
    opt(playgroundRateLimited?.headers, 'retry-after'),
    '429 documents Retry-After',
  );
  for (const header of [
    'x-playground-limit',
    'x-playground-remaining',
    'x-playground-reset-at',
  ]) {
    assert.ok(
      opt(playgroundRateLimited?.headers, header),
      `429 documents ${header}`,
    );
  }
  assert.ok(
    opt(opt(playgroundOperation.responses, '503')?.headers, 'retry-after'),
    '503 documents Retry-After',
  );

  await app.close();
});
