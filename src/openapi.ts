export function openApiDocument(): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Supermarket API',
      version: '0.1.0',
      description:
        'Sampled retail price estimates for ten Israeli chains. Public health and billing catalog endpoints need no HTTP credential. The developer console uses a session cookie and X-CSRF-Token, not a JWT. Search, chain status, and refresh routes require a developer API key and are metered against the caller tier quota and credit balance. Calls within the tier quota are free; calls beyond it are paid from credits, and 429 INSUFFICIENT_CREDITS is returned when credits cannot cover the request.',
    },
    paths: {
      '/health/live': {
        get: {
          operationId: 'live',
          responses: { '200': { description: 'Process is up' } },
        },
      },
      '/health/ready': {
        get: {
          operationId: 'ready',
          responses: {
            '200': { description: 'Database accepts a check' },
            '503': { description: 'Database unavailable' },
          },
        },
      },
      '/v1/search': {
        get: {
          operationId: 'search',
          security: [{ apiKeyAuth: [] }],
          parameters: [
            ...searchParameters,
            countryParameter,
            alternativeQueryParameter,
          ],
          responses: meteredResponses(
            'Scored product rows include the selected countryCode. Zero matches is an empty array.',
          ),
        },
      },
      '/v1/playground/search': {
        get: {
          operationId: 'playgroundSearch',
          description:
            'Public, unauthenticated search playground. Cookies and Authorization headers are ignored, and the call never touches API keys, credits, or customer metering. A single-use X-Turnstile-Token header is required. Checks run in order: cross-site Sec-Fetch-Site or a disallowed Origin fails with 403 FORBIDDEN, a missing token fails with 403 TURNSTILE_REQUIRED, and invalid input fails with 400 before any Redis, Cloudflare, or catalog work. Responses carry Cache-Control: no-store and are live and uncached. The default allowance is 20 successful searches per UTC day per IP, with 10 requests per minute per IP and 30 requests per minute globally, configurable through PLAYGROUND_IP_RPD, PLAYGROUND_IP_RPM, and PLAYGROUND_GLOBAL_RPM.',
          parameters: [
            ...searchParameters,
            countryParameter,
            alternativeQueryParameter,
            turnstileTokenParameter,
          ],
          responses: playgroundSearchResponses(),
        },
      },

      '/v1/refreshes': {
        post: {
          operationId: 'createRefresh',
          security: [{ apiKeyAuth: [] }],
          responses: meteredResponses(
            'Run admitted. dispatchState is ACKNOWLEDGED or UNCERTAIN',
            '202',
            { '409': { $ref: '#/components/responses/Error' } },
          ),
        },
      },
      '/v1/refreshes/{runId}': {
        get: {
          operationId: 'getRefresh',
          security: [{ apiKeyAuth: [] }],
          parameters: [
            {
              name: 'runId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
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
      ...consoleAuthPaths(),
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
                      tiers: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/Tier' },
                      },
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
          security: [{ apiKeyAuth: [] }],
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
          security: [{ apiKeyAuth: [] }],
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
                      description:
                        'Synthetic idempotency key scoped to the API key owner.',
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
      '/v1/billing/packs': {
        get: {
          operationId: 'listBillingPacks',
          description:
            'List available credit packs (pack_10usd: $10 / 10000 credits, pack_50usd: $50 / 55000 credits, pack_100usd: $100 / 115000 credits) and whether console mock top-up is available in the current environment.',
          responses: {
            '200': {
              description: 'Available credit packs and mock top-up flag',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['packs', 'mock_topup_enabled'],
                    properties: {
                      packs: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/BillingPack' },
                      },
                      mock_topup_enabled: { type: 'boolean' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/v1/billing/balance': {
        get: {
          operationId: 'getBillingBalance',
          description:
            'Return the signed-in developer credit balance. When no balance row exists, returns { balance: 0, updated_at: null }.',
          security: [{ cookieAuth: [] }],
          responses: {
            '200': {
              description: 'Current credit balance',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/BillingBalance' },
                },
              },
            },
            '401': consoleErrors['401'],
            '503': consoleErrors['503'],
          },
        },
      },
      '/v1/billing/summary': {
        get: {
          operationId: 'getBillingSummary',
          description:
            'Return credit usage and recorded payment totals for the signed-in developer over one UTC window. Rolling periods cover exactly 30, 60, or 90 elapsed days ending at as_of; ytd starts at midnight UTC on January 1 of the UTC year containing as_of. The window includes ledger rows with start <= created_at < as_of. Errors: 400 INVALID_PERIOD, 401 UNAUTHORIZED, 503 UNAVAILABLE.',
          security: [{ cookieAuth: [] }],
          parameters: [
            {
              name: 'period',
              in: 'query',
              schema: {
                type: 'string',
                enum: ['30d', '60d', '90d', 'ytd'],
                default: '30d',
              },
            },
          ],
          responses: {
            '200': {
              description: 'Totals for the selected period',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/BillingSummary' },
                },
              },
            },
            '400': consoleErrors['400'],
            '401': consoleErrors['401'],
            '503': consoleErrors['503'],
          },
        },
      },
      '/v1/billing/transactions': {
        get: {
          operationId: 'listBillingTransactions',
          description:
            'List one page of credit ledger transactions for the signed-in developer within one UTC window. The window matches GET /v1/billing/summary: rolling periods cover exactly 30, 60, or 90 elapsed days ending at as_of; ytd starts at midnight UTC on January 1 of the UTC year containing as_of. Rows satisfy start <= created_at < as_of, are ordered by created_at then id descending, and total is the exact window count from the same snapshot. A supplied as_of must be a valid ISO UTC timestamp at or before server time. Errors: 400 INVALID_PERIOD, 400 INVALID_AS_OF, 400 INVALID_LIMIT, 400 INVALID_OFFSET, 401 UNAUTHORIZED, 503 UNAVAILABLE.',
          security: [{ cookieAuth: [] }],
          parameters: [
            {
              name: 'period',
              in: 'query',
              schema: {
                type: 'string',
                enum: ['30d', '60d', '90d', 'ytd'],
                default: '30d',
              },
            },
            {
              name: 'as_of',
              in: 'query',
              description:
                'ISO UTC cutoff at or before server time. Defaults to server time.',
              schema: { type: 'string', format: 'date-time' },
            },
            {
              name: 'limit',
              in: 'query',
              schema: {
                type: 'integer',
                minimum: 1,
                maximum: 100,
                default: 20,
              },
            },
            {
              name: 'offset',
              in: 'query',
              schema: { type: 'integer', minimum: 0, default: 0 },
            },
          ],
          responses: {
            '200': {
              description:
                'One page of credit transactions with the exact window count',
              content: {
                'application/json': {
                  schema: {
                    $ref: '#/components/schemas/BillingTransactionsResponse',
                  },
                },
              },
            },
            '400': consoleErrors['400'],
            '401': consoleErrors['401'],
            '503': consoleErrors['503'],
          },
        },
      },
      '/v1/billing/key-usage': {
        get: {
          operationId: 'getBillingKeyUsage',
          description:
            'Return per-key usage for the signed-in developer over one UTC window. Rolling periods cover exactly 30, 60, or 90 elapsed days ending at as_of; ytd starts at midnight UTC on January 1 of the UTC year containing as_of. Responses carry Cache-Control: no-store. Errors: 400 INVALID_PERIOD, 400 INVALID_AS_OF, 401 UNAUTHORIZED, 503 UNAVAILABLE.',
          security: [{ cookieAuth: [] }],
          parameters: [
            {
              name: 'period',
              in: 'query',
              schema: {
                type: 'string',
                enum: ['30d', '60d', '90d', 'ytd'],
                default: '30d',
              },
            },
            {
              name: 'as_of',
              in: 'query',
              description:
                'ISO UTC cutoff at or before server time. Defaults to server time.',
              schema: { type: 'string', format: 'date-time' },
            },
          ],
          responses: {
            '200': {
              description: 'Per-key calls and credits for the selected window',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/KeyUsageResponse' },
                },
              },
            },
            '400': consoleErrors['400'],
            '401': consoleErrors['401'],
            '503': consoleErrors['503'],
          },
        },
      },
      '/v1/billing/subscription': {
        get: {
          operationId: 'getBillingSubscription',
          description:
            'Return the signed-in developer canonical subscription view: tier, provider status, paid window, pending downgrade, upgrade state, checkout options, and portal availability. Responses carry Cache-Control: no-store. Errors: 401 UNAUTHORIZED, 503 UNAVAILABLE.',
          security: [{ cookieAuth: [] }],
          responses: {
            '200': {
              description: 'Canonical subscription view',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SubscriptionView' },
                },
              },
            },
            '401': consoleErrors['401'],
            '503': consoleErrors['503'],
          },
        },
      },
      '/v1/billing/subscription/checkout': {
        post: {
          operationId: 'createSubscriptionCheckout',
          description:
            'Create a Paddle checkout for the signed-in developer to subscribe to a paid tier. Requires a session cookie and X-CSRF-Token. Errors: 400 INVALID_TIER, 401 UNAUTHORIZED, 403 CSRF, 409 CHECKOUT_UNAVAILABLE, 503 UNAVAILABLE.',
          security: [{ cookieAuth: [] }],
          parameters: [{ $ref: '#/components/parameters/CsrfToken' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['tier_id'],
                  properties: {
                    tier_id: {
                      type: 'string',
                      enum: ['paid_starter', 'paid_pro'],
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Checkout session created',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/CheckoutStartResult' },
                },
              },
            },
            '400': consoleErrors['400'],
            '401': consoleErrors['401'],
            '403': consoleErrors['403'],
            '409': { $ref: '#/components/responses/Error' },
            '503': consoleErrors['503'],
          },
        },
      },
      '/v1/billing/subscription/checkout/verify': {
        post: {
          operationId: 'verifySubscriptionCheckout',
          description:
            'Verify a Paddle checkout intent or transaction for the signed-in developer. Requires a session cookie and X-CSRF-Token. Errors: 400 INVALID_INTENT_ID / INVALID_TRANSACTION_ID, 401 UNAUTHORIZED, 403 CSRF, 409 CHECKOUT_VERIFY_FAILED, 503 UNAVAILABLE.',
          security: [{ cookieAuth: [] }],
          parameters: [{ $ref: '#/components/parameters/CsrfToken' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    intent_id: { type: 'string', format: 'uuid' },
                    transaction_id: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Verified subscription view',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SubscriptionView' },
                },
              },
            },
            '400': consoleErrors['400'],
            '401': consoleErrors['401'],
            '403': consoleErrors['403'],
            '409': { $ref: '#/components/responses/Error' },
            '503': consoleErrors['503'],
          },
        },
      },
      '/v1/billing/subscription/upgrade/preview': {
        post: {
          operationId: 'previewSubscriptionUpgrade',
          description:
            'Quote an upgrade to the next paid tier for the signed-in developer. Requires a session cookie and X-CSRF-Token. Errors: 400, 401 UNAUTHORIZED, 403 CSRF, 409 UPGRADE_NOT_AVAILABLE / UPGRADE_QUOTE_STALE, 503 UNAVAILABLE.',
          security: [{ cookieAuth: [] }],
          parameters: [{ $ref: '#/components/parameters/CsrfToken' }],
          responses: {
            '200': {
              description: 'Upgrade quote',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/UpgradePreview' },
                },
              },
            },
            '400': consoleErrors['400'],
            '401': consoleErrors['401'],
            '403': consoleErrors['403'],
            '409': { $ref: '#/components/responses/Error' },
            '503': consoleErrors['503'],
          },
        },
      },
      '/v1/billing/subscription/upgrade/confirm': {
        post: {
          operationId: 'confirmSubscriptionUpgrade',
          description:
            'Confirm a quoted upgrade for the signed-in developer. Requires a session cookie and X-CSRF-Token. Errors: 400 INVALID_UPGRADE_ID, 401 UNAUTHORIZED, 403 CSRF, 409 UPGRADE_QUOTE_STALE, 503 UNAVAILABLE.',
          security: [{ cookieAuth: [] }],
          parameters: [{ $ref: '#/components/parameters/CsrfToken' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['id'],
                  properties: {
                    id: { type: 'string', format: 'uuid' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Confirmed upgrade subscription view',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SubscriptionView' },
                },
              },
            },
            '400': consoleErrors['400'],
            '401': consoleErrors['401'],
            '403': consoleErrors['403'],
            '409': { $ref: '#/components/responses/Error' },
            '503': consoleErrors['503'],
          },
        },
      },
      '/v1/billing/subscription/downgrade': {
        post: {
          operationId: 'scheduleSubscriptionDowngrade',
          description:
            'Schedule a downgrade to take effect at a UTC boundary for the signed-in developer. Requires a session cookie and X-CSRF-Token. Errors: 400 INVALID_EFFECTIVE_AT, 401 UNAUTHORIZED, 403 CSRF, 409 DOWNGRADE_CONFLICT / DOWNGRADE_RENEWAL_LOCKED, 503 UNAVAILABLE.',
          security: [{ cookieAuth: [] }],
          parameters: [{ $ref: '#/components/parameters/CsrfToken' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['effective_at'],
                  properties: {
                    effective_at: { type: 'string', format: 'date-time' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Scheduled downgrade subscription view',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SubscriptionView' },
                },
              },
            },
            '400': consoleErrors['400'],
            '401': consoleErrors['401'],
            '403': consoleErrors['403'],
            '409': { $ref: '#/components/responses/Error' },
            '503': consoleErrors['503'],
          },
        },
      },
      '/v1/billing/subscription/cancel': {
        post: {
          operationId: 'cancelSubscription',
          description:
            'Schedule cancellation of the signed-in developer paid subscription at the end of the paid period. Requires a session cookie and X-CSRF-Token. Errors: 401 UNAUTHORIZED, 403 CSRF, 409 PAID_SUBSCRIPTION_REQUIRED / SUBSCRIPTION_CANNOT_CANCEL, 503 UNAVAILABLE.',
          security: [{ cookieAuth: [] }],
          parameters: [{ $ref: '#/components/parameters/CsrfToken' }],
          responses: {
            '200': {
              description: 'Cancellation scheduled subscription view',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SubscriptionView' },
                },
              },
            },
            '400': consoleErrors['400'],
            '401': consoleErrors['401'],
            '403': consoleErrors['403'],
            '409': { $ref: '#/components/responses/Error' },
            '503': consoleErrors['503'],
          },
        },
      },
      '/v1/billing/subscription/resume': {
        post: {
          operationId: 'resumeSubscription',
          description:
            'Resume a signed-in developer paid subscription scheduled for cancellation. Requires a session cookie and X-CSRF-Token. Errors: 401 UNAUTHORIZED, 403 CSRF, 409 SUBSCRIPTION_CANNOT_RESUME, 503 UNAVAILABLE.',
          security: [{ cookieAuth: [] }],
          parameters: [{ $ref: '#/components/parameters/CsrfToken' }],
          responses: {
            '200': {
              description: 'Cancellation removed subscription view',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SubscriptionView' },
                },
              },
            },
            '400': consoleErrors['400'],
            '401': consoleErrors['401'],
            '403': consoleErrors['403'],
            '409': { $ref: '#/components/responses/Error' },
            '503': consoleErrors['503'],
          },
        },
      },
      '/v1/billing/subscription/portal': {
        post: {
          operationId: 'openSubscriptionPortal',
          description:
            'Open the Paddle customer portal for the signed-in developer. Requires a session cookie and X-CSRF-Token. Errors: 400 INVALID_PORTAL_DESTINATION, 401 UNAUTHORIZED, 403 CSRF, 409 BILLING_CUSTOMER_MISSING, 503 BILLING_PORTAL_UNAVAILABLE.',
          security: [{ cookieAuth: [] }],
          parameters: [{ $ref: '#/components/parameters/CsrfToken' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['destination'],
                  properties: {
                    destination: {
                      type: 'string',
                      enum: ['overview', 'payment'],
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Portal session URL',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/PortalResponse' },
                },
              },
            },
            '400': consoleErrors['400'],
            '401': consoleErrors['401'],
            '403': consoleErrors['403'],
            '409': { $ref: '#/components/responses/Error' },
            '503': consoleErrors['503'],
          },
        },
      },
      '/v1/billing/webhooks/paddle/{environment}': {
        post: {
          operationId: 'receivePaddleWebhook',
          description:
            'Receive a Paddle webhook event as raw UTF-8 JSON signed with the Paddle-Signature header. Public (no authentication). The event is enqueued for processing. Errors: 415 UNSUPPORTED_MEDIA_TYPE, 404 NOT_FOUND, 401 UNAUTHORIZED, 503 BILLING_INBOX_UNAVAILABLE.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  description: 'Raw Paddle webhook event envelope (UTF-8 JSON)',
                },
              },
            },
          },
          parameters: [
            {
              name: 'environment',
              in: 'path',
              required: true,
              schema: { type: 'string', enum: ['sandbox', 'live'] },
            },
            {
              name: 'Paddle-Signature',
              in: 'header',
              required: true,
              schema: { type: 'string' },
              description:
                'Paddle webhook signature verified against the environment webhook secret',
            },
          ],
          responses: {
            '200': {
              description: 'Event received and enqueued',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['received'],
                    properties: {
                      received: { type: 'boolean', const: true },
                    },
                  },
                },
              },
            },
            '400': { $ref: '#/components/responses/Error' },
            '401': { $ref: '#/components/responses/Error' },
            '404': { $ref: '#/components/responses/Error' },
            '415': { $ref: '#/components/responses/Error' },
            '503': { $ref: '#/components/responses/Error' },
          },
        },
      },
      '/v1/usage': {
        get: {
          operationId: 'getUsage',
          description:
            'Return account-level daily and monthly search counts and tier caps for the signed-in developer. Returns 503 USAGE_UNAVAILABLE when Redis is not configured.',
          security: [{ cookieAuth: [] }],
          responses: {
            '200': {
              description: 'Account-level usage and tier caps',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/UsageResponse' },
                },
              },
            },
            '401': consoleErrors['401'],
            '503': consoleErrors['503'],
          },
        },
      },
      '/v1/billing/credits/mock-topup': {
        post: {
          operationId: 'mockTopUpCredits',
          summary: 'Console mock top-up',
          description:
            'Grants credits and records catalog USD cents on a mock_topup ledger entry without charging real money. Available only when explicitly enabled in an eligible non-production environment (local, staging, or sandbox); blocked in live production even when an enable flag is set. Requires a session cookie and X-CSRF-Token. Errors: 400 INVALID_PACK, 400 INVALID_REFERENCE_ID, 401 UNAUTHORIZED, 403 MOCK_TOPUP_DISABLED, 409 DUPLICATE_TRANSACTION (exact replay), 409 PAYMENT_REFERENCE_CONFLICT (conflicting pack or amount), 503 UNAVAILABLE.',
          security: [{ cookieAuth: [] }],
          parameters: [{ $ref: '#/components/parameters/CsrfToken' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['pack_id'],
                  properties: {
                    pack_id: {
                      type: 'string',
                      enum: ['pack_10usd', 'pack_50usd', 'pack_100usd'],
                    },
                    reference_id: {
                      type: 'string',
                      minLength: 1,
                      maxLength: 128,
                      pattern: '^[A-Za-z0-9_.:-]+$',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Mock top-up succeeded; real credits granted and nothing charged',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/TopUpResult' },
                },
              },
            },
            '400': consoleErrors['400'],
            '401': consoleErrors['401'],
            '403': consoleErrors['403'],
            '409': { $ref: '#/components/responses/Error' },
            '503': consoleErrors['503'],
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
                  description:
                    'Enabled markets returned with UNSUPPORTED_COUNTRY.',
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
            tier: {
              type: 'string',
              enum: ['free', 'paid_starter', 'paid_pro'],
            },
          },
        },
        ApiKeyMetadata: {
          type: 'object',
          required: [
            'id',
            'key_id',
            'key_type',
            'key_last4',
            'is_active',
            'revoked_at',
            'expires_at',
            'created_at',
            'label',
            'description',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            key_id: { type: 'string' },
            key_type: { type: 'string', enum: ['live', 'test'] },
            key_last4: { type: 'string' },
            is_active: { type: 'boolean' },
            revoked_at: { type: 'string', format: 'date-time', nullable: true },
            expires_at: { type: 'string', format: 'date-time', nullable: true },
            created_at: { type: 'string', format: 'date-time' },
            label: {
              type: 'string',
              maxLength: 80,
              nullable: true,
              description:
                'Optional user-defined label (trimmed, at most 80 Unicode code points; blank values stored as null).',
            },
            description: {
              type: 'string',
              maxLength: 500,
              nullable: true,
              description:
                'Optional user-defined description (trimmed, at most 500 Unicode code points; blank values stored as null).',
            },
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
        ApiKeyListResponse: {
          type: 'object',
          additionalProperties: false,
          required: ['keys', 'total', 'limit', 'offset'],
          properties: {
            keys: {
              type: 'array',
              items: { $ref: '#/components/schemas/ApiKeyMetadata' },
            },
            total: { type: 'integer', minimum: 0 },
            limit: { type: 'integer', minimum: 0 },
            offset: { type: 'integer', minimum: 0 },
          },
        },
        PublicApiKey: {
          allOf: [
            { $ref: '#/components/schemas/ApiKeyMetadata' },
            {
              type: 'object',
              required: ['last_used_at'],
              properties: {
                last_used_at: {
                  type: 'string',
                  format: 'date-time',
                  nullable: true,
                  description:
                    'ISO UTC timestamp of the most recent authenticated request made with the key, or null when the key has never been used.',
                },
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
            'monthly_price_cents',
          ],
          properties: {
            id: { type: 'string', enum: ['free', 'paid_starter', 'paid_pro'] },
            name: { type: 'string' },
            daily_search_cap: { type: 'integer', nullable: true },
            monthly_search_cap: { type: 'integer', nullable: true },
            credit_per_search: { type: 'integer' },
            monthly_price_cents: {
              type: 'integer',
              description: 'Monthly subscription price in USD cents',
            },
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
        BillingPack: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'amount_usd', 'credits'],
          properties: {
            id: {
              type: 'string',
              enum: ['pack_10usd', 'pack_50usd', 'pack_100usd'],
            },
            amount_usd: { type: 'integer', enum: [10, 50, 100] },
            credits: { type: 'integer', enum: [10000, 55000, 115000] },
          },
        },
        BillingBalance: {
          type: 'object',
          additionalProperties: false,
          required: ['balance', 'updated_at'],
          properties: {
            balance: { type: 'integer', minimum: 0 },
            updated_at: { type: 'string', format: 'date-time', nullable: true },
          },
        },
        BillingSummary: {
          type: 'object',
          additionalProperties: false,
          required: [
            'period',
            'as_of',
            'credits_used',
            'money_spent_cents',
            'has_unpriced_purchases',
          ],
          properties: {
            period: { type: 'string', enum: ['30d', '60d', '90d', 'ytd'] },
            as_of: {
              type: 'string',
              format: 'date-time',
              description:
                'Server-issued UTC cutoff (exclusive) for the window.',
            },
            credits_used: {
              type: 'integer',
              minimum: 0,
              description:
                'Positive magnitude of credits deducted by api_call rows in the window.',
            },
            money_spent_cents: {
              type: 'integer',
              minimum: 0,
              description:
                'Sum of recorded USD cents on topup, mock_topup, and x402_topup rows in the window.',
            },
            has_unpriced_purchases: {
              type: 'boolean',
              description:
                'True when the window includes a purchase whose amount_cents is not recorded.',
            },
          },
        },
        BillingTransaction: {
          type: 'object',
          additionalProperties: false,
          required: [
            'id',
            'amount',
            'amount_cents',
            'reason',
            'reference_id',
            'created_at',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            amount: { type: 'integer' },
            amount_cents: {
              type: 'integer',
              nullable: true,
              description:
                'Recorded USD cents for purchases; null when the row has no price.',
            },
            reason: { type: 'string' },
            reference_id: { type: 'string', nullable: true },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        BillingTransactionsResponse: {
          type: 'object',
          additionalProperties: false,
          required: [
            'period',
            'as_of',
            'transactions',
            'limit',
            'offset',
            'total',
            'has_more',
          ],
          properties: {
            period: { type: 'string', enum: ['30d', '60d', '90d', 'ytd'] },
            as_of: {
              type: 'string',
              format: 'date-time',
              description:
                'UTC cutoff (exclusive) shared with the summary window.',
            },
            transactions: {
              type: 'array',
              items: { $ref: '#/components/schemas/BillingTransaction' },
            },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
            offset: { type: 'integer', minimum: 0 },
            total: {
              type: 'integer',
              minimum: 0,
              description:
                'Exact number of transactions in the window, independent of the page.',
            },
            has_more: {
              type: 'boolean',
              description: 'True when offset + transactions.length < total.',
            },
          },
        },
        UsageTier: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'name', 'daily_search_cap', 'monthly_search_cap'],
          properties: {
            id: { type: 'string', enum: ['free', 'paid_starter', 'paid_pro'] },
            name: { type: 'string' },
            daily_search_cap: { type: 'integer', nullable: true },
            monthly_search_cap: { type: 'integer', nullable: true },
          },
        },
        UsageResponse: {
          type: 'object',
          additionalProperties: false,
          required: [
            'tier',
            'daily_count',
            'monthly_count',
            'daily_reset_at',
            'monthly_reset_at',
          ],
          properties: {
            tier: { $ref: '#/components/schemas/UsageTier' },
            daily_count: { type: 'integer', minimum: 0 },
            monthly_count: { type: 'integer', minimum: 0 },
            daily_reset_at: { type: 'string', format: 'date-time' },
            monthly_reset_at: { type: 'string', format: 'date-time' },
          },
        },
        SubscriptionView: {
          type: 'object',
          additionalProperties: false,
          required: [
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
          ],
          properties: {
            tier_id: { type: 'string' },
            status: {
              type: 'string',
              enum: [
                'none',
                'active',
                'past_due',
                'canceled',
                'paused',
                'trialing',
              ],
            },
            environment: {
              type: ['string', 'null'],
              enum: ['sandbox', 'live', null],
            },
            paid_from: { type: ['string', 'null'], format: 'date-time' },
            paid_through: { type: ['string', 'null'], format: 'date-time' },
            access_until: { type: ['string', 'null'], format: 'date-time' },
            cancellation_at: { type: ['string', 'null'], format: 'date-time' },
            pending_downgrade: {
              type: ['object', 'null'],
              required: ['target_tier_id', 'effective_at', 'status'],
              properties: {
                target_tier_id: { type: 'string' },
                effective_at: { type: 'string', format: 'date-time' },
                status: { type: 'string' },
              },
            },
            upgrade_state: {
              type: ['object', 'null'],
              required: [
                'id',
                'status',
                'due_now_cents',
                'next_total_cents',
                'recurring_total_cents',
                'expires_at',
              ],
              properties: {
                id: { type: 'string', format: 'uuid' },
                status: { type: 'string' },
                due_now_cents: { type: 'integer' },
                next_total_cents: { type: 'integer' },
                recurring_total_cents: { type: 'integer' },
                expires_at: { type: 'string', format: 'date-time' },
              },
            },
            checkout_options: {
              type: 'object',
              required: [
                'enabled',
                'environment',
                'available_tiers',
                'open_intent',
              ],
              properties: {
                enabled: { type: 'boolean' },
                environment: {
                  type: ['string', 'null'],
                  enum: ['sandbox', 'live', null],
                },
                available_tiers: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['tier_id', 'name', 'monthly_price_cents'],
                    properties: {
                      tier_id: { type: 'string' },
                      name: { type: 'string' },
                      monthly_price_cents: { type: 'integer' },
                    },
                  },
                },
                open_intent: {
                  type: ['object', 'null'],
                  required: [
                    'intent_id',
                    'tier_id',
                    'transaction_id',
                    'confirmation_pending',
                  ],
                  properties: {
                    intent_id: { type: 'string', format: 'uuid' },
                    tier_id: { type: 'string' },
                    transaction_id: { type: ['string', 'null'] },
                    confirmation_pending: { type: 'boolean' },
                  },
                },
              },
            },
            portal_available: { type: 'boolean' },
          },
        },
        CheckoutStartResult: {
          type: 'object',
          additionalProperties: false,
          required: [
            'environment',
            'client_token',
            'transaction_id',
            'intent_id',
          ],
          properties: {
            environment: { type: 'string', enum: ['sandbox', 'live'] },
            client_token: { type: 'string' },
            transaction_id: { type: 'string' },
            intent_id: { type: 'string', format: 'uuid' },
          },
        },
        UpgradePreview: {
          type: 'object',
          additionalProperties: false,
          required: [
            'id',
            'due_now_cents',
            'next_total_cents',
            'recurring_total_cents',
            'currency',
            'expires_at',
            'renews_at',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            due_now_cents: { type: 'integer' },
            next_total_cents: { type: 'integer' },
            recurring_total_cents: { type: 'integer' },
            currency: { type: 'string', enum: ['USD'] },
            expires_at: { type: 'string', format: 'date-time' },
            renews_at: { type: 'string', format: 'date-time' },
          },
        },
        PortalResponse: {
          type: 'object',
          additionalProperties: false,
          required: ['url'],
          properties: {
            url: { type: 'string', format: 'uri' },
          },
        },
        KeyUsageResponse: {
          type: 'object',
          additionalProperties: false,
          required: ['period', 'as_of', 'keys'],
          properties: {
            period: { type: 'string', enum: ['30d', '60d', '90d', 'ytd'] },
            as_of: { type: 'string', format: 'date-time' },
            keys: {
              type: 'array',
              items: {
                type: 'object',
                required: [
                  'id',
                  'key_id',
                  'label',
                  'key_type',
                  'is_active',
                  'revoked_at',
                  'created_at',
                  'last_used_at',
                  'calls_count',
                  'credits_used',
                ],
                properties: {
                  id: { type: 'string', format: 'uuid' },
                  key_id: { type: 'string' },
                  label: { type: ['string', 'null'] },
                  key_type: { type: 'string', enum: ['live', 'test'] },
                  is_active: { type: 'boolean' },
                  revoked_at: { type: ['string', 'null'], format: 'date-time' },
                  created_at: { type: 'string', format: 'date-time' },
                  last_used_at: {
                    type: ['string', 'null'],
                    format: 'date-time',
                  },
                  calls_count: { type: 'integer', minimum: 0 },
                  credits_used: { type: 'integer', minimum: 0 },
                },
              },
            },
          },
        },
        TopUpResult: {
          type: 'object',
          additionalProperties: false,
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
      },
      headers: {
        'x-payment-mode': {
          description:
            'Sandbox-only discovery hint on 429 INSUFFICIENT_CREDITS. Absent in production and on other 429 responses.',
          schema: { type: 'string', enum: ['mock'] },
        },
      },
      securitySchemes: {
        apiKeyAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'API key',
          description:
            'Developer API key in the form sk_live_<keyId>_<secret> or sk_test_<keyId>_<secret>. This credential cannot call console routes.',
        },
        cookieAuth: {
          type: 'apiKey',
          in: 'cookie',
          name: 'scrapy-session-local',
          description:
            'Opaque session cookie. The production name is __Host-scrapy-session. It is not a JWT and cannot call the data plane.',
        },
      },
      parameters: {
        CsrfToken: {
          name: 'X-CSRF-Token',
          in: 'header',
          required: true,
          schema: { type: 'string', minLength: 43, maxLength: 43 },
          description:
            'HMAC proof bound to the session or pre-auth context cookie.',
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
          description:
            'Tier quota exhausted and credits insufficient to cover the request (INSUFFICIENT_CREDITS)',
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
  {
    name: 'queryType',
    in: 'query',
    required: true,
    schema: { enum: ['name', 'sku'] },
  },
  {
    name: 'q',
    in: 'query',
    required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 },
  },
];

const countryParameter = {
  name: 'country',
  in: 'query',
  required: true,
  schema: { type: 'string', pattern: '^[A-Za-z]{2}$' },
};
const alternativeQuerySchema = {
  type: 'string',
  minLength: 1,
  maxLength: 200,
  description: 'Alternate wording for a name search.',
};
const alternativeQueryParameter = {
  name: 'alternativeQuery',
  in: 'query',
  schema: alternativeQuerySchema,
};

const turnstileTokenParameter = {
  name: 'X-Turnstile-Token',
  in: 'header',
  required: true,
  schema: { type: 'string', minLength: 1, maxLength: 2048 },
  description:
    'Single-use Cloudflare Turnstile token. Kept out of the URL, browser history, and query logs.',
};

type OpenApiFragment = Record<string, unknown>;

const playgroundQuotaHeaders: Record<string, OpenApiFragment> = {
  'x-playground-limit': {
    description:
      'Daily playground allowance for the caller IP. Defaults to 20 successful searches per UTC day.',
    schema: { type: 'integer', minimum: 0 },
  },
  'x-playground-remaining': {
    description:
      'Successful playground searches remaining today for the caller IP after this request.',
    schema: { type: 'integer', minimum: 0 },
  },
  'x-playground-reset-at': {
    description:
      'UTC timestamp when the daily playground allowance resets at 00:00 UTC.',
    schema: { type: 'string', format: 'date-time' },
  },
};

const playgroundRetryAfterHeader: OpenApiFragment = {
  description: 'Seconds until the tripped playground window resets.',
  schema: { type: 'integer', minimum: 0 },
};

function playgroundSearchResponses(): Record<string, OpenApiFragment> {
  const errorBody = {
    'application/json': {
      schema: { $ref: '#/components/schemas/Error' },
    },
  };
  return {
    '200': {
      description:
        'Raw scored product rows identical to GET /v1/search. Zero matches is an empty array.',
      headers: playgroundQuotaHeaders,
      content: {
        'application/json': {
          schema: {
            type: 'array',
            description:
              'Scored product rows with public catalog fields plus a numeric score.',
            items: {
              type: 'object',
              additionalProperties: true,
              required: ['score'],
              properties: { score: { type: 'number' } },
            },
          },
        },
      },
    },
    '400': {
      description:
        'VALIDATION_ERROR for unknown, missing, or malformed parameters, or UNSUPPORTED_COUNTRY with supportedCountries when the country is not an enabled market.',
      content: errorBody,
    },
    '403': {
      description:
        'FORBIDDEN for a cross-site Sec-Fetch-Site or disallowed Origin, TURNSTILE_REQUIRED when X-Turnstile-Token is missing or blank, or TURNSTILE_FAILED when Cloudflare rejects or has already seen the token. TURNSTILE_FAILED also carries the playground quota headers.',
      content: errorBody,
    },
    '429': {
      description:
        'PLAYGROUND_RATE_LIMITED when the per-IP daily allowance, per-IP minute budget, or global minute ceiling is exhausted. The daily slot is not consumed.',
      headers: {
        ...playgroundQuotaHeaders,
        'retry-after': playgroundRetryAfterHeader,
      },
      content: errorBody,
    },
    '503': {
      description:
        'PLAYGROUND_UNAVAILABLE when the playground is disabled or unconfigured, Redis is unavailable, or Cloudflare Turnstile verification cannot be reached.',
      headers: { 'retry-after': playgroundRetryAfterHeader },
      content: errorBody,
    },
  };
}

const creditRemainingHeader: OpenApiFragment = {
  description:
    'Credits remaining after the request is settled. Quota-covered calls leave the balance unchanged; failed requests are not charged. Zero when denied for insufficient credits.',
  schema: { type: 'integer', minimum: 0 },
};

const tierCapRemainingHeader: OpenApiFragment = {
  description:
    'Requests remaining in the active daily or monthly tier cap. Quota-covered successful calls consume the cap; over-quota calls are billed to credits and leave it at zero. -1 when unlimited.',
  schema: { type: 'integer' },
};

const tierResetAtHeader: OpenApiFragment = {
  description: 'UTC timestamp at which the active tier window resets.',
  schema: { type: 'string', format: 'date-time' },
};

const meteringHeaders: Record<string, OpenApiFragment> = {
  'x-credits-remaining': creditRemainingHeader,
  'x-tier-cap-remaining': tierCapRemainingHeader,
  'x-tier-reset-at': tierResetAtHeader,
  'retry-after': {
    description:
      'Seconds until the client may retry. Sent on 429 INSUFFICIENT_CREDITS as 0 because a top-up unblocks the request immediately.',
    schema: { type: 'integer', minimum: 0 },
  },
};

const meteredSuccessHeaders: Record<string, OpenApiFragment> = {
  'x-credits-remaining': creditRemainingHeader,
  'x-tier-cap-remaining': tierCapRemainingHeader,
  'x-tier-reset-at': tierResetAtHeader,
};

function meteredResponses(
  description: string,
  successStatus: '200' | '202' = '200',
  extraResponses: Record<string, OpenApiFragment> = {},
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

const consoleErrors = {
  '400': { $ref: '#/components/responses/Error' },
  '401': { $ref: '#/components/responses/Error' },
  '403': { $ref: '#/components/responses/Error' },
  '429': { $ref: '#/components/responses/Error' },
  '503': { $ref: '#/components/responses/Error' },
};

function consoleMutation(
  operationId: string,
  description: string,
  success: string,
): OpenApiFragment {
  return {
    post: {
      operationId,
      description,
      security: [{ cookieAuth: [] }],
      parameters: [{ $ref: '#/components/parameters/CsrfToken' }],
      responses: { [success]: { description }, ...consoleErrors },
    },
  };
}

function consoleAuthPaths(): Record<string, OpenApiFragment> {
  return {
    '/v1/auth/csrf': {
      post: {
        operationId: 'authCsrf',
        description:
          'Bootstrap a CSRF proof. Sets a context cookie only when no live session exists.',
        responses: {
          '200': { description: 'CSRF token' },
          '403': consoleErrors['403'],
        },
      },
    },
    '/v1/auth/signup': consoleMutation(
      'authSignup',
      'Create a password account and session cookie.',
      '201',
    ),
    '/v1/auth/signin': consoleMutation(
      'authSignin',
      'Password sign-in. Sets a session cookie.',
      '200',
    ),
    '/v1/auth/password/add': consoleMutation(
      'authPasswordAdd',
      'Add the first password to a Google-only account.',
      '204',
    ),
    '/v1/auth/password/change': consoleMutation(
      'authPasswordChange',
      'Change the password and replace the session cookie.',
      '200',
    ),
    '/v1/auth/session/renew': consoleMutation(
      'authSessionRenew',
      'Extend the idle deadline, throttled to five minutes.',
      '200',
    ),
    '/v1/auth/sessions': {
      get: {
        operationId: 'authListSessions',
        description: 'List live sessions for the signed-in user.',
        security: [{ cookieAuth: [] }],
        responses: {
          '200': { description: 'Live sessions' },
          '401': consoleErrors['401'],
        },
      },
    },
    '/v1/auth/sessions/{id}': {
      delete: {
        operationId: 'authRevokeSession',
        description: 'Revoke one owned session.',
        security: [{ cookieAuth: [] }],
        parameters: [
          { $ref: '#/components/parameters/CsrfToken' },
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: { '204': { description: 'Revoked' }, ...consoleErrors },
      },
    },
    '/v1/auth/logout': consoleMutation(
      'authLogout',
      'Revoke the current session.',
      '204',
    ),
    '/v1/auth/logout-all': consoleMutation(
      'authLogoutAll',
      'Revoke every session by bumping the security version.',
      '204',
    ),
    '/v1/auth/google/status': {
      get: {
        operationId: 'authGoogleStatus',
        description: 'Whether Google sign-in is configured.',
        responses: { '200': { description: 'Google is enabled' } },
      },
    },
    '/v1/auth/google/start': consoleMutation(
      'authGoogleStart',
      'Begin a Google sign-in or link attempt.',
      '200',
    ),
    '/v1/auth/google/callback': {
      get: {
        operationId: 'authGoogleCallback',
        description:
          'Google redirect target. Responds with 303 to a fixed console path.',
        responses: {
          '303': { description: 'Redirect to the console' },
          '400': consoleErrors['400'],
        },
      },
    },
    '/v1/auth/google/complete': consoleMutation(
      'authGoogleComplete',
      'Consume a one-time Google completion.',
      '200',
    ),
    '/v1/auth/google/link': {
      delete: {
        operationId: 'authGoogleUnlink',
        description: 'Unlink Google from the signed-in account.',
        security: [{ cookieAuth: [] }],
        parameters: [{ $ref: '#/components/parameters/CsrfToken' }],
        responses: { '204': { description: 'Unlinked' }, ...consoleErrors },
      },
    },
    '/v1/session': {
      get: {
        operationId: 'sessionEnvelope',
        description: 'Current session envelope. Requires the session cookie.',
        security: [{ cookieAuth: [] }],
        responses: {
          '200': { description: 'Session envelope' },
          '401': consoleErrors['401'],
        },
      },
    },
    '/v1/auth/keys': {
      get: {
        operationId: 'listApiKeys',
        summary: 'List API keys',
        description:
          'List API keys for the signed-in user. Each item returns public key metadata (including nullable label and description) without plaintext secrets or hashes.',
        security: [{ cookieAuth: [] }],
        parameters: [
          {
            name: 'limit',
            in: 'query',
            schema: { type: 'integer', minimum: 0, default: 50 },
          },
          {
            name: 'offset',
            in: 'query',
            schema: { type: 'integer', minimum: 0, default: 0 },
          },
        ],
        responses: {
          '200': {
            description: 'Paginated public API key metadata',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ApiKeyListResponse' },
              },
            },
          },
          '400': consoleErrors['400'],
          '401': consoleErrors['401'],
          '503': consoleErrors['503'],
        },
      },
      post: {
        operationId: 'createApiKey',
        summary: 'Create an API key',
        description:
          'Create an API key with optional expiry, label (max 80 Unicode code points), and description (max 500 Unicode code points). Leading/trailing whitespace is trimmed and blank strings are stored as null. The plaintext secret is returned once.',
        security: [{ cookieAuth: [] }],
        parameters: [{ $ref: '#/components/parameters/CsrfToken' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['key_type'],
                properties: {
                  key_type: { type: 'string', enum: ['live', 'test'] },
                  expires_at: {
                    type: 'string',
                    format: 'date-time',
                    nullable: true,
                    description:
                      'Optional future UTC expiry timestamp; null or omitted creates a non-expiring key.',
                  },
                  label: {
                    type: 'string',
                    maxLength: 80,
                    nullable: true,
                    description:
                      'Optional key label (trimmed, at most 80 Unicode code points; blank or null stores null).',
                  },
                  description: {
                    type: 'string',
                    maxLength: 500,
                    nullable: true,
                    description:
                      'Optional key description (trimmed, at most 500 Unicode code points; blank or null stores null).',
                  },
                },
              },
              example: {
                key_type: 'live',
                label: 'Production checkout',
                description: 'Used by the checkout service',
              },
            },
          },
        },
        responses: {
          '201': {
            description:
              'Created key with one-time plaintext secret and public metadata',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ApiKeyResponse' },
              },
            },
          },
          ...consoleErrors,
        },
      },
    },
    '/v1/auth/keys/{id}': {
      patch: {
        operationId: 'updateApiKeyMetadata',
        summary: 'Update API key metadata',
        description:
          'Partially update the label and/or description of an owned API key. Omitted fields preserve their stored values; explicit null or blank strings clear them to null. Rejects empty bodies, unknown fields, invalid types, and values exceeding 80 (label) or 500 (description) Unicode code points. Expiry, key material, revoked state, and owner remain unchanged. Missing and foreign keys both return 404 KEY_NOT_FOUND.',
        security: [{ cookieAuth: [] }],
        parameters: [
          { $ref: '#/components/parameters/CsrfToken' },
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                minProperties: 1,
                properties: {
                  label: {
                    type: 'string',
                    maxLength: 80,
                    nullable: true,
                    description:
                      'Optional key label (trimmed, at most 80 Unicode code points; blank or null clears to null).',
                  },
                  description: {
                    type: 'string',
                    maxLength: 500,
                    nullable: true,
                    description:
                      'Optional key description (trimmed, at most 500 Unicode code points; blank or null clears to null).',
                  },
                },
              },
              example: {
                label: 'Production checkout',
                description: 'Used by the checkout service',
              },
            },
          },
        },
        responses: {
          '200': {
            description:
              'Updated public key metadata (neither plaintext secret nor hash)',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ApiKeyMetadata' },
              },
            },
          },
          '400': consoleErrors['400'],
          '401': consoleErrors['401'],
          '403': consoleErrors['403'],
          '404': { $ref: '#/components/responses/Error' },
          '415': { $ref: '#/components/responses/Error' },
          '503': consoleErrors['503'],
        },
      },
    },
    '/v1/auth/keys/{id}/revoke': consoleMutation(
      'revokeApiKey',
      'Revoke one owned API key.',
      '204',
    ),
    '/v1/auth/keys/{id}/rotate': {
      post: {
        operationId: 'rotateApiKey',
        summary: 'Rotate an API key',
        description:
          'Atomically revoke an owned, unrevoked API key and issue one replacement with the same key type, label, and description. The plaintext replacement secret is returned once.',
        security: [{ cookieAuth: [] }],
        parameters: [
          { $ref: '#/components/parameters/CsrfToken' },
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  expires_at: {
                    type: ['string', 'null'],
                    format: 'date-time',
                    description:
                      'Use a timestamp strictly later than server time or null for no expiry. Omit to inherit a future expiry or no expiry. An expired key requires an explicit choice.',
                  },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description:
              'Replacement key with one-time plaintext secret and public metadata',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ApiKeyResponse' },
              },
            },
          },
          ...consoleErrors,
          '404': {
            $ref: '#/components/responses/Error',
            description:
              'Key is missing, owned by another user, or already revoked',
          },
          '413': { $ref: '#/components/responses/Error' },
          '415': { $ref: '#/components/responses/Error' },
        },
      },
    },
  };
}
