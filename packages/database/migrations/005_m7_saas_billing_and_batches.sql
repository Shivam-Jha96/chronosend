-- Migration 005: Milestone M7 SaaS Subscriptions & Bulk CSV Import Batches (OMNI-07, OMNI-08)
-- Zero name hash columns (BR-05). Forward-compatible additive tables only.

CREATE TABLE IF NOT EXISTS user_subscriptions (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tier VARCHAR(16) NOT NULL DEFAULT 'FREE',
  stripe_customer_id VARCHAR(128) UNIQUE,
  stripe_subscription_id VARCHAR(128) UNIQUE,
  status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
  current_period_end TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_subscription_tier CHECK (tier IN ('FREE', 'PRO', 'BUSINESS')),
  CONSTRAINT chk_subscription_status CHECK (
    status IN ('ACTIVE', 'TRIALING', 'PAST_DUE', 'CANCELLED', 'INCOMPLETE')
  )
);

CREATE TABLE IF NOT EXISTS schedule_import_batches (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  total_rows INTEGER NOT NULL DEFAULT 0,
  accepted_rows INTEGER NOT NULL DEFAULT 0,
  rejected_rows INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'PROCESSING',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_import_batch_counts CHECK (
    total_rows >= 0 AND accepted_rows >= 0 AND rejected_rows >= 0
  ),
  CONSTRAINT chk_import_batch_status CHECK (
    status IN ('PROCESSING', 'COMPLETED', 'PARTIAL', 'FAILED')
  )
);

CREATE INDEX IF NOT EXISTS idx_import_batches_user
  ON schedule_import_batches (user_id, created_at DESC);
