-- Stage 4: local mock payment receipts with owner-scoped idempotency.
CREATE TABLE IF NOT EXISTS sandbox_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reference_id TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  credits INTEGER NOT NULL,
  status TEXT NOT NULL,
  previous_balance BIGINT,
  new_balance BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, reference_id)
);
