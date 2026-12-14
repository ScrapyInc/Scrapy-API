-- Fresh-install service schema. There is no migration path from the JWT model:
-- drop the old schema and apply this file. See SPEC-auth.md §9.

-- Subscription tiers
CREATE TABLE IF NOT EXISTS tiers (
  id TEXT PRIMARY KEY,                -- 'free', 'paid_starter', 'paid_pro'
  name TEXT NOT NULL,
  daily_search_cap INTEGER,           -- null = unlimited
  monthly_search_cap INTEGER,         -- null = unlimited
  credit_per_search INTEGER NOT NULL DEFAULT 1,
  credit_per_batch_query INTEGER NOT NULL DEFAULT 1,
  monthly_price_cents INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Idempotent column addition for existing installations
ALTER TABLE tiers ADD COLUMN IF NOT EXISTS monthly_price_cents INTEGER NOT NULL DEFAULT 0;

-- Users who sign up for the platform
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  security_version INTEGER NOT NULL DEFAULT 0,
  google_link_revision INTEGER NOT NULL DEFAULT 0,
  full_name TEXT,
  avatar_url TEXT,
  tier_id TEXT NOT NULL DEFAULT 'free' REFERENCES tiers(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT users_email_normalized CHECK (email = lower(btrim(email)))
);

-- One Google identity per user; one user per (issuer, subject)
CREATE TABLE IF NOT EXISTS google_identities (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  CONSTRAINT google_identities_canonical_issuer
    CHECK (issuer = 'https://accounts.google.com')
);
CREATE UNIQUE INDEX IF NOT EXISTS google_identities_issuer_subject_unique
  ON google_identities (issuer, subject);

-- Opaque cookie sessions. Only a SHA-256 digest of the cookie secret is stored.
CREATE TABLE IF NOT EXISTS user_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  secret_digest VARCHAR(64) NOT NULL,
  security_version INTEGER NOT NULL,
  sign_in_method TEXT NOT NULL DEFAULT 'password',
  created_at TIMESTAMPTZ NOT NULL,
  last_activity_at TIMESTAMPTZ NOT NULL,
  idle_expires_at TIMESTAMPTZ NOT NULL,
  absolute_expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revocation_reason VARCHAR(40),
  device_label VARCHAR(120),
  CONSTRAINT user_sessions_sign_in_method_check
    CHECK (sign_in_method IN ('password', 'google'))
);
CREATE UNIQUE INDEX IF NOT EXISTS user_sessions_secret_digest_unique
  ON user_sessions (secret_digest);
CREATE INDEX IF NOT EXISTS user_sessions_user_id_idx ON user_sessions (user_id);
CREATE INDEX IF NOT EXISTS user_sessions_effective_expiry_idx
  ON user_sessions (LEAST(idle_expires_at, absolute_expires_at, revoked_at));

-- Short-lived pre-auth browser contexts
CREATE TABLE IF NOT EXISTS pre_auth_contexts (
  secret_digest VARCHAR(64) PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS pre_auth_contexts_expires_at_idx
  ON pre_auth_contexts (expires_at);

-- One-time OAuth attempts and completion tokens
CREATE TABLE IF NOT EXISTS google_attempts (
  state_digest VARCHAR(64) PRIMARY KEY,
  context_digest VARCHAR(64) REFERENCES pre_auth_contexts(secret_digest) ON DELETE CASCADE,
  session_id UUID REFERENCES user_sessions(id) ON DELETE CASCADE,
  link_revision INTEGER,
  nonce VARCHAR(43),
  encrypted_verifier TEXT,
  completion_digest VARCHAR(64),
  completion_proof JSONB,
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT google_attempts_binding_check CHECK (
    (context_digest IS NOT NULL AND session_id IS NULL AND link_revision IS NULL) OR
    (context_digest IS NULL AND session_id IS NOT NULL AND link_revision IS NOT NULL)
  ),
  CONSTRAINT google_attempts_proof_check CHECK (
    (nonce IS NULL) = (encrypted_verifier IS NULL) AND
    (completion_digest IS NULL) = (completion_proof IS NULL) AND
    (completion_digest IS NULL OR encrypted_verifier IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS google_attempts_context_expiry_idx
  ON google_attempts (context_digest, expires_at);
CREATE INDEX IF NOT EXISTS google_attempts_session_expiry_idx
  ON google_attempts (session_id, expires_at);
CREATE INDEX IF NOT EXISTS google_attempts_expiry_idx
  ON google_attempts (expires_at, state_digest);
CREATE UNIQUE INDEX IF NOT EXISTS google_attempts_completion_unique
  ON google_attempts (completion_digest);

-- API keys issued to users
CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_id TEXT UNIQUE NOT NULL,            -- short public id, e.g. 7f3a9c2e. Embedded in the plaintext key.
  key_type TEXT NOT NULL,                 -- 'live' | 'test'
  key_last4 TEXT NOT NULL,                -- last 4 chars of the secret, for display only
  key_hash TEXT NOT NULL,                 -- HMAC-SHA256(secret, API_KEY_PEPPER). Deterministic; NOT a password hash.
  is_active BOOLEAN NOT NULL DEFAULT true,
  revoked_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,                 -- null = no expiration, key lasts until re-revoked
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  label TEXT,                             -- optional display name, max 80 code points, null = none
  description TEXT,                       -- optional note, max 500 code points, null = none
  -- Reserved for future per-key restrictions feature
  allowed_ips TEXT[],                     -- unused until future feature
  allowed_origins TEXT[],                 -- unused until future feature
  restriction_mode TEXT DEFAULT 'none',   -- 'none' | 'ip' | 'origin' | 'both'
  last_used_at TIMESTAMPTZ                -- null = key has never been used for a successful auth
);

-- Optional user-entered metadata. Retained databases receive the columns additively; existing keys keep NULL.
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS label TEXT;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS description TEXT;
-- Key-usage telemetry: retained databases receive the column additively; existing keys keep NULL.
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id);
-- key_id is UNIQUE, so lookups by key_id use the unique index directly.

-- API key format and storage
-- Plaintext key (shown once at issuance / rotation): sk_live_<key_id>_<secret>
--   key_id  = short random public id (e.g. 7f3a9c2e), embedded in the key so the row can be looked up by it
--   secret  = crypto.randomBytes(32) encoded as base64url (256 bits of entropy)
-- Storage:
--   key_hash = HMAC-SHA256(secret, API_KEY_PEPPER) - deterministic, indexable, compared in constant time
--   API_KEY_PEPPER lives in the app environment only; it is never written to the database.
-- Password hashing is deliberately not used for API keys: high-entropy random keys only need a keyed digest.

-- Credit balance per user
CREATE TABLE IF NOT EXISTS credit_balances (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance BIGINT NOT NULL DEFAULT 0,  -- credits
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Credit ledger: every top-up and deduction
CREATE TABLE IF NOT EXISTS credit_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount BIGINT NOT NULL,             -- positive = top-up, negative = deduction
  amount_cents BIGINT,                -- integer USD cents for purchases; null when unpriced
  reason TEXT NOT NULL,               -- 'topup', 'x402_topup', 'api_call'
  reference_id TEXT,                  -- external payment id or api key id
  api_key_id UUID REFERENCES api_keys(id) ON DELETE SET NULL, -- key used for api_call rows; null for top-ups
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE credit_transactions
  ADD COLUMN IF NOT EXISTS amount_cents BIGINT;
-- Key-usage telemetry: retained databases receive the column additively; existing rows keep NULL.
ALTER TABLE credit_transactions
  ADD COLUMN IF NOT EXISTS api_key_id UUID REFERENCES api_keys(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_credit_transactions_user_key_created
  ON credit_transactions (user_id, api_key_id, created_at DESC) WHERE api_key_id IS NOT NULL;

-- Local sandbox payment receipts with owner-scoped idempotency
CREATE TABLE IF NOT EXISTS sandbox_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reference_id TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  credits INTEGER NOT NULL,
  status TEXT NOT NULL,               -- 'approved', 'declined', 'failed'
  previous_balance BIGINT,
  new_balance BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, reference_id)
);

-- Seed tiers
INSERT INTO tiers (id, name, daily_search_cap, monthly_search_cap, credit_per_search, credit_per_batch_query, monthly_price_cents)
VALUES
  ('free', 'Free', 100, NULL, 1, 1, 0),
  ('paid_starter', 'Starter', 10000, NULL, 1, 1, 1000),
  ('paid_pro', 'Pro', NULL, NULL, 1, 1, 8000)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  daily_search_cap = EXCLUDED.daily_search_cap,
  monthly_search_cap = EXCLUDED.monthly_search_cap,
  credit_per_search = EXCLUDED.credit_per_search,
  credit_per_batch_query = EXCLUDED.credit_per_batch_query,
  monthly_price_cents = EXCLUDED.monthly_price_cents;

-- Paddle subscription state is independent of prepaid credits.
CREATE TABLE IF NOT EXISTS user_subscriptions (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tier_id TEXT NOT NULL DEFAULT 'free' REFERENCES tiers(id),
  environment TEXT CHECK (environment IN ('sandbox', 'live')),
  customer_id TEXT,
  subscription_id TEXT,
  provider_status TEXT CHECK (provider_status IN ('active', 'past_due', 'canceled', 'paused', 'trialing')),
  payment_id TEXT,
  paid_tier_id TEXT REFERENCES tiers(id),
  paid_from TIMESTAMPTZ,
  paid_through TIMESTAMPTZ,
  access_until TIMESTAMPTZ,
  cancellation_at TIMESTAMPTZ,
  renewal_failure_id TEXT,
  renewal_failed_at TIMESTAMPTZ,
  reconcile_at TIMESTAMPTZ,
  projection_version INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT user_subscriptions_paid_period_check CHECK (
    num_nonnulls(payment_id, paid_tier_id, paid_from, paid_through) = 0 OR
    (num_nonnulls(payment_id, paid_tier_id, paid_from, paid_through) = 4 AND paid_through > paid_from)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS user_subscriptions_customer_unique
  ON user_subscriptions (environment, customer_id) WHERE customer_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS user_subscriptions_subscription_unique
  ON user_subscriptions (environment, subscription_id) WHERE subscription_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS user_subscriptions_reconcile_due_idx
  ON user_subscriptions (reconcile_at, user_id) WHERE reconcile_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS paddle_checkout_intents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'live')),
  price_id TEXT NOT NULL,
  customer_id TEXT,
  transaction_id TEXT,
  provider_reference UUID NOT NULL,
  create_attempted_at TIMESTAMPTZ,
  confirmation_pending BOOLEAN NOT NULL DEFAULT false,
  reconcile_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS paddle_checkout_intents_open_user_unique
  ON paddle_checkout_intents (user_id) WHERE closed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS paddle_checkout_intents_transaction_unique
  ON paddle_checkout_intents (environment, transaction_id) WHERE transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS paddle_checkout_intents_reconcile_due_idx
  ON paddle_checkout_intents (reconcile_at, id)
  WHERE closed_at IS NULL AND reconcile_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS paddle_upgrades (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  id UUID NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'live')),
  customer_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  from_price_id TEXT NOT NULL,
  to_price_id TEXT NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  due_now_cents INTEGER NOT NULL CHECK (due_now_cents >= 0),
  next_total_cents INTEGER NOT NULL CHECK (next_total_cents >= 0),
  recurring_total_cents INTEGER NOT NULL CHECK (recurring_total_cents >= 0),
  expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('quoted', 'confirming', 'declined', 'failed', 'completed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS paddle_downgrades (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  id UUID NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'live')),
  customer_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  target_price_id TEXT NOT NULL,
  effective_at TIMESTAMPTZ NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  status TEXT NOT NULL CHECK (status IN ('confirming', 'scheduled', 'failed', 'closed')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS paddle_event_inbox (
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'live')),
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_token UUID,
  lease_until TIMESTAMPTZ,
  processed_at TIMESTAMPTZ,
  PRIMARY KEY (environment, event_id)
);
CREATE INDEX IF NOT EXISTS paddle_event_inbox_due_idx
  ON paddle_event_inbox (available_at, received_at, environment, event_id)
  WHERE processed_at IS NULL;
