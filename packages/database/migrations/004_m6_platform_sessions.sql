-- Migration 004: Milestone M6 Omnichannel Platform Sessions & Multi-Channel Routing (OMNI-01..04, 06)
-- Polymorphic KMS envelope-encrypted session/token storage with zero name hashes (BR-05 / T-M6-02).

CREATE TABLE IF NOT EXISTS user_platform_sessions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id VARCHAR(32) NOT NULL,
  account_identifier VARCHAR(128) NOT NULL,
  credentials_encrypted BYTEA NOT NULL,
  dek_encrypted BYTEA NOT NULL,
  kms_key_id VARCHAR(128) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_health_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_platform_sessions_channel_account UNIQUE (channel_id, account_identifier),
  CONSTRAINT chk_platform_session_status CHECK (
    status IN ('ACTIVE', 'PENDING_PAIRING', 'DISCONNECTED', 'REVOKED', 'ERROR')
  )
);

CREATE INDEX IF NOT EXISTS idx_platform_sessions_user
  ON user_platform_sessions (user_id, channel_id);

ALTER TABLE scheduled_messages
  ADD COLUMN IF NOT EXISTS channel_id VARCHAR(32) NOT NULL DEFAULT 'whatsapp-cloud-api',
  ADD COLUMN IF NOT EXISTS platform_session_id UUID REFERENCES user_platform_sessions(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_scheduled_messages_channel_due
  ON scheduled_messages (channel_id, scheduled_at ASC)
  WHERE status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION');
