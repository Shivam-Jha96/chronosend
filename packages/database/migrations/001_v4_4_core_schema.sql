-- ==============================================================================
-- 001_v4_4_core_schema.sql
-- Model C v4.4 HYBRID — Authoritative PostgreSQL 16+ Core Schema (EPIC-04 / #38)
--
-- Architecture Guarantees:
--   - 10-State `scheduled_message_status` FSM (Erratum A.2 #3)
--   - 5 Core Business Tables + 2 Operational Statelessness Tables
--   - Native BYTEA AES-256-GCM storage & full 64-hex HMAC-SHA256 phone blind indexes
--   - ZERO low-entropy name hash columns (BR-05 / FR-SEC-02)
--   - Monthly range-partitioned `scheduled_message_events` (Tier-2 90d Option A)
--   - Zero-lock partial indexes for polling, escalation, and 10s Lease Reaper
-- ==============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ------------------------------------------------------------------------------
-- 1. Canonical 10-State Lifecycle Enum (Erratum A.2 #3)
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'scheduled_message_status') THEN
    CREATE TYPE scheduled_message_status AS ENUM (
      'PENDING',               -- Initial state: Awaiting T-10m advance notice
      'NOTIFIED',              -- T-10m sent: Sender in active review window
      'FAST_TRACK',            -- Schedules created <10m from trigger: T0 card combined
      'AWAITING_CONFIRMATION', -- T0 card dispatched: Waiting for personal tap or T+3m escalation
      'DISPATCHING',           -- Bot Fallback active: Worker holds atomic CAS lease
      'SENT_VIA_PERSONAL',     -- Personal wa.me send confirmed: TERMINAL SUCCESS ($0)
      'SENT_VIA_BOT',          -- Bot Relay delivered via Meta Cloud API: TERMINAL SUCCESS
      'FAILED',                -- Terminal failure: Retries exhausted or unrecoverable error
      'CANCELLED',             -- Cancelled by sender or via recipient STOP / UNSUBSCRIBE: TERMINAL
      'EXPIRED'                -- No personal confirmation + Auto-Fallback OFF: TERMINAL
    );
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 2. Core Table 1: Users (PII Encrypted via App_DEK, Zero Name Hashes)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_phone_hash VARCHAR(64) UNIQUE NOT NULL,       -- Full 64-hex HMAC-SHA256(PHONE_PEPPER, E164)
  sender_phone_encrypted BYTEA NOT NULL,               -- Versioned BYTEA AES-256-GCM (App_DEK)
  sender_name_encrypted BYTEA NOT NULL,                -- Versioned BYTEA AES-256-GCM (NO NAME HASH)
  timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
  monthly_quota_period VARCHAR(7) NOT NULL DEFAULT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM'),
  monthly_scheduled_count INT NOT NULL DEFAULT 0 CHECK (monthly_scheduled_count >= 0),
  rolling_24h_scheduled_count INT NOT NULL DEFAULT 0 CHECK (rolling_24h_scheduled_count >= 0),
  is_circuit_breaker_active BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ------------------------------------------------------------------------------
-- 3. Core Table 2: Master Scheduled Messages Ledger
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS scheduled_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,

  -- Cryptographic Blind Indexes & Encrypted PII (Zero Name Hashes)
  sender_phone_hash VARCHAR(64) NOT NULL,
  sender_phone_encrypted BYTEA NOT NULL,
  recipient_phone_hash VARCHAR(64) NOT NULL,
  recipient_phone_encrypted BYTEA NOT NULL,
  recipient_name_encrypted BYTEA NOT NULL,

  -- Single-Use DEK Envelope Encryption Payload (Tier 1: <= 24h Crypto-Shredding)
  message_content_encrypted BYTEA NOT NULL,
  dek_encrypted BYTEA NOT NULL,
  kms_key_id VARCHAR(128) NOT NULL,
  salt_id VARCHAR(64) NOT NULL DEFAULT 'v1',
  content_sha256 CHAR(64) NOT NULL,                    -- Preserved 90d for spam fingerprinting

  -- Pre-generated Official wa.me Deep Link (wiped to '' on Tier-1 shred)
  wa_me_link TEXT NOT NULL,

  -- Temporal Anchors & Timezone Tracking
  scheduled_at TIMESTAMPTZ NOT NULL,
  notify_at TIMESTAMPTZ NOT NULL,
  notified_at TIMESTAMPTZ,
  escalated_at TIMESTAMPTZ,                            -- T+3m single-send atomic guard (TC-FSM-03)
  dispatched_at TIMESTAMPTZ,
  personal_send_confirmed_at TIMESTAMPTZ,              -- Critical zero-double-send anchor
  sender_timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '90 days'),

  -- Hybrid Operational Controls & Optimistic Locking
  dispatch_mode VARCHAR(16) NOT NULL DEFAULT 'HYBRID'
    CHECK (dispatch_mode IN ('HYBRID', 'PERSONAL_ONLY', 'BOT_ONLY')),
  auto_fallback BOOLEAN NOT NULL DEFAULT FALSE,
  fallback_reason VARCHAR(64),
  status scheduled_message_status NOT NULL DEFAULT 'PENDING',
  version INT NOT NULL DEFAULT 1 CHECK (version >= 1),

  -- Concurrency, Worker Leases & Bounded Retries
  lease_timeout_at TIMESTAMPTZ,
  lease_owner VARCHAR(64),
  next_retry_at TIMESTAMPTZ,
  retry_count INT NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  max_retries INT NOT NULL DEFAULT 3 CHECK (max_retries BETWEEN 1 AND 3),

  -- Distributed Idempotency & Meta Cloud API v22.0 Binding
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  meta_message_id VARCHAR(128) UNIQUE,
  fbtrace_id VARCHAR(128),
  error_code VARCHAR(32),
  error_message TEXT,

  -- Recipient Consent Mirror
  consent_status VARCHAR(32) NOT NULL DEFAULT 'UNKNOWN'
    CHECK (consent_status IN ('UNKNOWN', 'OPTED_IN', 'OPTED_OUT')),
  consent_proof_at TIMESTAMPTZ,

  -- Meta UTILITY Template Configuration (en_US)
  template_name VARCHAR(64) NOT NULL DEFAULT 'scheduled_relay_v1',
  template_language VARCHAR(16) NOT NULL DEFAULT 'en_US',

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Integrity Constraints (EP04-T1)
  CONSTRAINT chk_notify_precedes_schedule CHECK (notify_at <= scheduled_at),
  CONSTRAINT chk_retry_bounds CHECK (retry_count <= max_retries)
);

-- ------------------------------------------------------------------------------
-- 4. Core Table 3: Two-Tier Recipient Consents (Tier-4: 2-Year Statutory Proof)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS recipient_consents (
  sender_phone_hash VARCHAR(64) NOT NULL,
  recipient_phone_hash VARCHAR(64) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'OPTED_IN'
    CHECK (status IN ('OPTED_IN', 'OPTED_OUT')),
  source VARCHAR(32) NOT NULL,                         -- 'PEER_INVITE', 'INBOUND_START', 'INBOUND_YES'
  meta_message_id VARCHAR(128),
  consent_proof_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  opt_in_expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '2 years'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (sender_phone_hash, recipient_phone_hash)
);

-- ------------------------------------------------------------------------------
-- 5. Core Table 4: Global Opt-Out Blacklist (Mandatory Bare STOP Compliance)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS recipient_global_opt_outs (
  recipient_phone_hash VARCHAR(64) PRIMARY KEY,
  opted_out_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source VARCHAR(32) NOT NULL DEFAULT 'INBOUND_STOP',
  meta_message_id VARCHAR(128),
  reason TEXT DEFAULT 'Recipient sent bare STOP',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ------------------------------------------------------------------------------
-- 6. Core Table 5: Monthly Range-Partitioned Audit Log (Tier-2: 90d Option A)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS scheduled_message_events (
  event_id BIGSERIAL NOT NULL,
  message_id UUID NOT NULL REFERENCES scheduled_messages(id) ON DELETE CASCADE,
  from_status scheduled_message_status,
  to_status scheduled_message_status NOT NULL,
  version INT NOT NULL,
  actor VARCHAR(32) NOT NULL,                          -- 'SYSTEM', 'ALICE', 'BOB', 'WORKER'
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, created_at)
) PARTITION BY RANGE (created_at);

-- Dynamic monthly partition generator for `scheduled_message_events`
CREATE OR REPLACE FUNCTION ensure_scheduled_message_events_partitions(p_months_ahead INT DEFAULT 3)
RETURNS INT
LANGUAGE plpgsql
AS $$
DECLARE
  v_month_start TIMESTAMPTZ;
  v_month_end TIMESTAMPTZ;
  v_partition_name TEXT;
  v_created INT := 0;
  v_i INT;
BEGIN
  FOR v_i IN 0..GREATEST(p_months_ahead, 1) LOOP
    v_month_start := date_trunc('month', NOW() AT TIME ZONE 'UTC') + make_interval(months => v_i);
    v_month_end := v_month_start + INTERVAL '1 month';
    v_partition_name := format(
      'scheduled_message_events_%s',
      to_char(v_month_start, 'YYYY_MM')
    );

    IF to_regclass(format('%I', v_partition_name)) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE %I PARTITION OF scheduled_message_events FOR VALUES FROM (%L) TO (%L)',
        v_partition_name,
        v_month_start AT TIME ZONE 'UTC',
        v_month_end AT TIME ZONE 'UTC'
      );
      v_created := v_created + 1;
    END IF;
  END LOOP;
  RETURN v_created;
END;
$$;

-- Provision current + next 3 monthly partitions immediately
SELECT ensure_scheduled_message_events_partitions(3);

-- ------------------------------------------------------------------------------
-- 7. Operational Stateless Table 1: Inbound Webhook Idempotency (24h Retention)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inbound_webhook_events (
  webhook_event_id VARCHAR(128) PRIMARY KEY,
  source VARCHAR(32) NOT NULL DEFAULT 'META_WHATSAPP',
  event_type VARCHAR(64) NOT NULL,
  payload_sha256 CHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);

-- ------------------------------------------------------------------------------
-- 8. Operational Stateless Table 2: Multi-Turn Conversation State (15m TTL)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS conversation_states (
  sender_phone_hash VARCHAR(64) PRIMARY KEY,
  state_step VARCHAR(64) NOT NULL,
  draft_payload_encrypted BYTEA,
  dek_encrypted BYTEA,
  version INT NOT NULL DEFAULT 1,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '15 minutes'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ------------------------------------------------------------------------------
-- 9. High-Performance Partial & Operational Indexes (Zero-Lock Polling)
-- ------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_events_message
  ON scheduled_message_events (message_id, created_at);

CREATE INDEX IF NOT EXISTS idx_due_notifications
  ON scheduled_messages (notify_at)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_due_dispatch
  ON scheduled_messages (scheduled_at)
  WHERE status IN ('NOTIFIED', 'FAST_TRACK');

CREATE INDEX IF NOT EXISTS idx_due_confirmation
  ON scheduled_messages (scheduled_at)
  WHERE status = 'AWAITING_CONFIRMATION';

CREATE INDEX IF NOT EXISTS idx_due_escalation
  ON scheduled_messages (scheduled_at)
  WHERE status = 'AWAITING_CONFIRMATION' AND escalated_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_lease_reaper
  ON scheduled_messages (lease_timeout_at)
  WHERE status = 'DISPATCHING' AND lease_timeout_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_user_quotas
  ON scheduled_messages (user_id, created_at)
  WHERE status != 'CANCELLED';

CREATE INDEX IF NOT EXISTS idx_expires_at
  ON scheduled_messages (expires_at);

CREATE INDEX IF NOT EXISTS idx_recipient_lookup
  ON scheduled_messages (recipient_phone_hash, status);

CREATE INDEX IF NOT EXISTS idx_content_hash
  ON scheduled_messages (content_sha256, created_at);

CREATE INDEX IF NOT EXISTS idx_inbound_webhook_events_created_at
  ON inbound_webhook_events (created_at);

CREATE INDEX IF NOT EXISTS idx_conversation_states_updated_at
  ON conversation_states (updated_at);
