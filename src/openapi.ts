export function openApiDocument(countryRequired = false): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Supermarket API',
      version: '0.1.0',
      description:
        'Sampled retail price estimates for ten Israeli chains. Public health, auth, and billing catalog endpoints need no HTTP credential. Search, batch search, chain status, and refresh routes require a developer API key and are metered against the caller tier cap and credit balance.',
    },
    paths: {
      '/health/live': { get: { operationId: 'live', responses: { '200': { description: 'Process is up' } } } },
      '/health/ready': { get: { operationId: 'ready', responses: { '200': { description: 'Database accepts a check' }, '503': { description: 'Database unavailable' } } } },
      '/v1/search': {
        get: {
          operationId: 'search',
          security: [{ apiKeyAuth: [] }],
          parameters: [
            ...searchParameters,
            ...(countryRequired ? [countryParameter, alternativeQueryParameter] : [limitPerChainParameter]),
          ],
          responses: meteredResponses(
            countryRequired
              ? 'Scored product rows include the selected countryCode. Zero matches is an empty array.'
              : 'Scored rows. Each item is a camelCase public.products row minus runId, updatedAt, nameTokens, and normalizedName, plus score. Zero matches is an empty array.'
          ),
        },
      },
      '/v1/search/batch': {
        post: {
          operationId: 'searchBatch',
          security: [{ apiKeyAuth: [] }],
          parameters: [countryRequired ? countryParameter : limitPerChainParameter],
          requestBody: batchRequestBody(countryRequired),
          responses: meteredResponses('Results in request order'),
        },
      },
      '/v1/refreshes': {
        post: {
          operationId: 'createRefresh',
          security: [{ apiKeyAuth: [] }],
          responses: meteredResponses(
            'Run admitted. dispatchState is ACKNOWLEDGED or UNCERTAIN',
            '202',
            { '409': { $ref: '#/components/responses/Error' } }
          ),
        },
      },
      '/v1/refreshes/{runId}': {
        get: {
          operationId: 'getRefresh',
          security: [{ apiKeyAuth: [] }],
          parameters: [{ name: 'runId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: meteredResponses('Run status', '200', {
            '404': { $ref: '#/components/responses/Error' },
          }),
        },
      },
      '/v1/chains': {
        get: {
          operationId: 'listChains',
          security: [{ apiKeyAuth: [] }],
          responses: meteredResponses('Chain publication status'),
        },
      },
      '/v1/auth/signup': {
        post: {
          operationId: 'signup',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password'],
                  properties: {
                    email: { type: 'string', format: 'email' },
                    password: { type: 'string', minLength: 8 },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description: 'User created (no API key issued at signup)',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['user', 'token', 'refreshToken'],
                    properties: {
                      user: { $ref: '#/components/schemas/User' },
                      token: { type: 'string' },
                      refreshToken: { type: 'string' },
                    },
                  },
                },
              },
            },
            '400': { $ref: '#/components/responses/Error' },
            '409': { $ref: '#/components/responses/Error' },
          },
        },
      },
      '/v1/auth/login': {
        post: {
          operationId: 'login',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password'],
                  properties: {
                    email: { type: 'string', format: 'email' },
                    password: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Access token + refresh token',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['token', 'refreshToken', 'user'],
                    properties: {
                      token: { type: 'string' },
                      refreshToken: { type: 'string' },
                      user: { $ref: '#/components/schemas/User' },
                    },
                  },
                },
              },
            },
            '400': { $ref: '#/components/responses/Error' },
            '401': { $ref: '#/components/responses/Error' },
          },
        },
      },
      '/v1/auth/refresh': {
        post: {
          operationId: 'refreshToken',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['refresh_token'],
                  properties: {
                    refresh_token: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'New access token + new refresh token',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['token', 'refreshToken', 'user'],
                    properties: {
                      token: { type: 'string' },
                      refreshToken: { type: 'string' },
                      user: { $ref: '#/components/schemas/User' },
                    },
                  },
                },
              },
            },
            '400': { $ref: '#/components/responses/Error' },
            '401': { $ref: '#/components/responses/Error' },
          },
        },
      },
      '/v1/auth/keys': {
        post: {
          operationId: 'createApiKey',
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['key_type'],
                  properties: {
                    key_type: { type: 'string', enum: ['live', 'test'] },
                    expires_at: { type: 'string', format: 'date-time' },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description: 'API key created (plaintext shown once)',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiKeyResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/Error' },
            '401': { $ref: '#/components/responses/Error' },
          },
        },
        get: {
          operationId: 'listApiKeys',
          security: [{ bearerAuth: [] }],
          responses: {
            '200': {
              description: 'List of API keys (metadata only)',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['keys', 'total', 'limit', 'offset'],
                    properties: {
                      keys: { type: 'array', items: { $ref: '#/components/schemas/ApiKeyMetadata' } },
                      total: { type: 'integer' },
                      limit: { type: 'integer' },
                      offset: { type: 'integer' },
                    },
                  },
                },
              },
            },
            '401': { $ref: '#/components/responses/Error' },
          },
        },
      },
      '/v1/auth/keys/{id}/revoke': {
        post: {
          operationId: 'revokeApiKey',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '204': { description: 'API key revoked' },
            '401': { $ref: '#/components/responses/Error' },
            '404': { $ref: '#/components/responses/Error' },
          },
        },
      },
      '/v1/auth/keys/{id}/rotate': {
        post: {
          operationId: 'rotateApiKey',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'New API key (plaintext shown once)',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiKeyResponse' },
                },
              },
            },
            '401': { $ref: '#/components/responses/Error' },
            '404': { $ref: '#/components/responses/Error' },
          },
        },
      },
      '/v1/billing/tiers': {
        get: {
          operationId: 'listBillingTiers',
          responses: {
            '200': {
              description: 'Available subscription tiers',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['tiers'],
                    properties: {
                      tiers: { type: 'array', items: { $ref: '#/components/schemas/Tier' } },
                    },
                  },
                },
              },
            },
            '503': { $ref: '#/components/responses/Error' },
          },
        },
      },
      '/v1/billing/credits/topup': {
        post: {
          operationId: 'topUpCredits',
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['pack_id'],
                  properties: {
                    pack_id: {
                      type: 'string',
                      enum: ['pack_10usd', 'pack_50usd', 'pack_100usd'],
                    },
                    amount_usd: { type: 'number' },
                    credits: { type: 'integer' },
                    reference_id: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Credits added to the developer balance',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/TopUpResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/Error' },
            '401': { $ref: '#/components/responses/Error' },
            '404': { $ref: '#/components/responses/Error' },
            '409': { $ref: '#/components/responses/Error' },
            '503': { $ref: '#/components/responses/Error' },
          },
        },
      },
      '/v1/billing/credits/mock-payment': {
        post: {
          operationId: 'mockPaymentTopUp',
          summary: 'Sandbox-only mock payment top-up',
          description:
            'Simulates a payment locally and grants Stage 2 credits in the dedicated sandbox service database. Registered only when PAYMENT_SANDBOX_ENABLED=true outside production and SANDBOX_SERVICE_DATABASE_URL points to a separate database. Production never registers this route and never emits x-payment-mode. Requires a valid Bearer test API key; no wallet, chain, RPC, or real payment credential is used. Reference prefixes decline_ and fail_ produce deterministic declined and unavailable fixtures.',
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['pack_id', 'reference_id'],
                  properties: {
                    pack_id: {
                      type: 'string',
                      enum: ['pack_10usd', 'pack_50usd', 'pack_100usd'],
                    },
                    reference_id: {
                      type: 'string',
                      minLength: 1,
                      maxLength: 200,
                      description: 'Synthetic idempotency key scoped to the API key owner.',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Mock payment approved; credits added atomically',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/MockPaymentResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/Error' },
            '401': { $ref: '#/components/responses/Error' },
            '402': { $ref: '#/components/responses/Error' },
            '403': { $ref: '#/components/responses/Error' },
            '409': { $ref: '#/components/responses/Error' },
            '503': { $ref: '#/components/responses/Error' },
          },
        },
      },
    },
    components: {
      schemas: {
        Error: {
          type: 'object',
          required: ['error', 'requestId'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: { type: 'string' },
                supportedCountries: {
                  type: 'array',
                  description: 'Enabled markets returned with UNSUPPORTED_COUNTRY.',
                  items: { type: 'string', pattern: '^[A-Z]{2}$' },
                },
                message: { type: 'string' },
                details: { type: 'array', items: { type: 'object' } },
              },
            },
            requestId: { type: 'string' },
          },
        },
        User: {
          type: 'object',
          required: ['id', 'email', 'tier'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            email: { type: 'string', format: 'email' },
            tier: { type: 'string', enum: ['free', 'paid_starter', 'paid_pro'] },
          },
        },
        ApiKeyMetadata: {
          type: 'object',
          required: ['id', 'key_id', 'key_type', 'key_last4', 'is_active', 'created_at'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            key_id: { type: 'string' },
            key_type: { type: 'string', enum: ['live', 'test'] },
            key_last4: { type: 'string' },
            is_active: { type: 'boolean' },
            revoked_at: { type: 'string', format: 'date-time', nullable: true },
            expires_at: { type: 'string', format: 'date-time', nullable: true },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        ApiKeyResponse: {
          allOf: [
            { $ref: '#/components/schemas/ApiKeyMetadata' },
            {
              type: 'object',
              required: ['plaintext'],
              properties: {
                plaintext: { type: 'string' },
              },
            },
          ],
        },
        Tier: {
          type: 'object',
          required: [
            'id',
            'name',
            'daily_search_cap',
            'monthly_search_cap',
            'credit_per_search',
            'credit_per_batch_query',
          ],
          properties: {
            id: { type: 'string', enum: ['free', 'paid_starter', 'paid_pro'] },
            name: { type: 'string' },
            daily_search_cap: { type: 'integer', nullable: true },
            monthly_search_cap: { type: 'integer', nullable: true },
            credit_per_search: { type: 'integer' },
            credit_per_batch_query: { type: 'integer' },
          },
        },
        TopUpResponse: {
          type: 'object',
          required: [
            'developer_id',
            'previous_balance',
            'added_credits',
            'new_balance',
            'transaction_id',
          ],
          properties: {
            developer_id: { type: 'string', format: 'uuid' },
            previous_balance: { type: 'integer' },
            added_credits: { type: 'integer' },
            new_balance: { type: 'integer' },
            transaction_id: { type: 'string', format: 'uuid' },
          },
        },
        MockPaymentResponse: {
          type: 'object',
          additionalProperties: false,
          required: [
            'payment_mode',
            'reference_id',
            'pack_id',
            'credits_added',
            'previous_balance',
            'new_balance',
          ],
          properties: {
            payment_mode: { const: 'mock' },
            reference_id: { type: 'string' },
            pack_id: {
              type: 'string',
              enum: ['pack_10usd', 'pack_50usd', 'pack_100usd'],
            },
            credits_added: { type: 'integer' },
            previous_balance: { type: 'integer' },
            new_balance: { type: 'integer' },
          },
        },
      },
      headers: {
        'x-payment-mode': {
          description:
            'Sandbox-only discovery hint on 429 INSUFFICIENT_CREDITS. Absent in production and on other 429 causes such as tier caps.',
          schema: { type: 'string', enum: ['mock'] },
        },
      },
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
        apiKeyAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'API key',
          description: 'Developer API key in the form sk_live_<keyId>_<secret> or sk_test_<keyId>_<secret>.',
        },
      },
      responses: {
        Error: {
          description: 'Error response',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Error' },
            },
          },
        },
        MeteringLimitExceeded: {
          description: 'Tier cap exceeded (TIER_CAP_EXCEEDED) or insufficient credits (INSUFFICIENT_CREDITS)',
          headers: {
            ...meteringHeaders,
            'x-payment-mode': { $ref: '#/components/headers/x-payment-mode' },
          },
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Error' },
            },
          },
        },
      },
    },
  };
}

const searchParameters = [
  { name: 'queryType', in: 'query', required: true, schema: { enum: ['name', 'sku'] } },
  { name: 'q', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 200 } },
];

const limitPerChainParameter = {
  name: 'limitPerChain', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 10, default: 1 },
};
const countryParameter = {
  name: 'country', in: 'query', required: true, schema: { type: 'string', pattern: '^[A-Za-z]{2}$' },
};
const alternativeQuerySchema = {
  type: 'string', minLength: 1, maxLength: 200, description: 'Alternate wording for a name search.',
};
const alternativeQueryParameter = { name: 'alternativeQuery', in: 'query', schema: alternativeQuerySchema };

type OpenApiFragment = Record<string, unknown>;

const meteringHeaders: Record<string, OpenApiFragment> = {
  'x-credits-remaining': {
    description: 'Credits remaining after the request is settled. Zero when denied for insufficient credits.',
    schema: { type: 'integer', minimum: 0 },
  },
  'x-tier-cap-remaining': {
    description: 'Requests remaining in the active daily or monthly tier cap. Zero when the cap is exhausted, -1 when unlimited.',
    schema: { type: 'integer' },
  },
  'x-tier-reset-at': {
    description: 'UTC timestamp at which the active tier window resets.',
    schema: { type: 'string', format: 'date-time' },
  },
  'retry-after': {
    description: 'Seconds until the active tier window resets. Sent when the tier cap is exceeded.',
    schema: { type: 'integer', minimum: 0 },
  },
};

const meteredSuccessHeaders: Record<string, OpenApiFragment> = {
  'x-credits-remaining': meteringHeaders['x-credits-remaining']!,
  'x-tier-cap-remaining': meteringHeaders['x-tier-cap-remaining']!,
  'x-tier-reset-at': meteringHeaders['x-tier-reset-at']!,
};

function meteredResponses(
  description: string,
  successStatus: '200' | '202' = '200',
  extraResponses: Record<string, OpenApiFragment> = {}
): Record<string, OpenApiFragment> {
  return {
    [successStatus]: { description, headers: meteredSuccessHeaders },
    ...extraResponses,
    '400': { $ref: '#/components/responses/Error' },
    '401': { $ref: '#/components/responses/Error' },
    '429': { $ref: '#/components/responses/MeteringLimitExceeded' },
    '503': { $ref: '#/components/responses/Error' },
  };
}

function batchRequestBody(countryRequired: boolean): OpenApiFragment {
  return {
    required: true,
    content: {
      'application/json': {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['queries'],
          properties: {
            queries: {
              type: 'array',
              minItems: 1,
              maxItems: 10,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'queryType', 'q'],
                properties: {
                  id: { type: 'string', minLength: 1, maxLength: 64 },
                  queryType: { type: 'string', enum: ['name', 'sku'] },
                  q: { type: 'string', minLength: 1, maxLength: 200 },
                  ...(countryRequired ? { alternativeQuery: alternativeQuerySchema } : {}),
                },
                ...(countryRequired ? {
                  dependentSchemas: { alternativeQuery: { properties: { queryType: { const: 'name' } } } },
                } : {}),
              },
            },
          },
        },
      },
    },
  };
}
