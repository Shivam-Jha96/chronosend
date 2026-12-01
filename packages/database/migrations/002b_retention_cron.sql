-- ==============================================================================
-- 002b_retention_cron.sql
-- Model C v4.4 HYBRID — 4-Tier Automated Data Retention Cron (EPIC-13 / #37)
--
-- Enforces BR-05, FR-SEC-03, FR-SEC-04 & Errata A.2 #1 / #2:
--   - Tier 1 (<= 24h post-terminal): Crypto-shred `dek_encrypted = E'\x00'::bytea`,
--     `message_content_encrypted = E'\x00'::bytea`, wipe `wa_me_link = ''`,
--     purge `inbound_webhook_events` (> 24h), purge `conversation_states` (> 15m).
--   - Tier 2 (90d Option A): Drop monthly `scheduled_message_events` partitions
--     older than 90 days (zero table lock contention) and batch-delete (`LIMIT 5000`)
--     expired `scheduled_messages` via `idx_expires_at`.
--   - Tier 3 (30d logs): Enforced in CloudWatch / Grafana Loki IaC (PR #32).
--   - Tier 4 (2y consent proof): `recipient_consents` and `recipient_global_opt_outs`
--     are preserved for statutory proof (GDPR Art. 7(1), India DPDP Sec. 6).
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Tier-2 Helper: Drop Expired Monthly `scheduled_message_events` Partitions
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION drop_expired_event_partitions(p_retention_days INT DEFAULT 90)
RETURNS INT
LANGUAGE plpgsql
AS $$
DECLARE
  v_cutoff_month DATE;
  v_part RECORD;
  v_part_month DATE;
  v_dropped INT := 0;
BEGIN
  v_cutoff_month := date_trunc('month', (NOW() AT TIME ZONE 'UTC') - make_interval(days => p_retention_days))::DATE;

  FOR v_part IN
    SELECT c.relname AS partition_name
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
    WHERE p.relname = 'scheduled_message_events'
      AND c.relname ~ '^scheduled_message_events_[0-9]{4}_[0-9]{2}$'
  LOOP
    v_part_month := to_date(substring(v_part.partition_name FROM '([0-9]{4}_[0-9]{2})$'), 'YYYY_MM');
    -- Drop partition only when its entire calendar month precedes the 90-day cutoff
    IF (v_part_month + INTERVAL '1 month')::DATE <= v_cutoff_month THEN
      EXECUTE format('DROP TABLE IF EXISTS %I', v_part.partition_name);
      v_dropped := v_dropped + 1;
    END IF;
  END LOOP;

  RETURN v_dropped;
END;
$$;

-- ------------------------------------------------------------------------------
-- 2. Tier-1 Helper: Crypto-Shred Terminal Payloads (<= 24h) & Wipe wa_me_link
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION run_tier1_crypto_shred()
RETURNS INT
LANGUAGE plpgsql
AS $$
DECLARE
  v_shredded INT;
BEGIN
  UPDATE scheduled_messages
  SET
    dek_encrypted = E'\\x00'::bytea,
    message_content_encrypted = E'\\x00'::bytea,
    wa_me_link = '',
    updated_at = NOW()
  WHERE status IN (
      'SENT_VIA_PERSONAL'::scheduled_message_status,
      'SENT_VIA_BOT'::scheduled_message_status,
      'FAILED'::scheduled_message_status,
      'CANCELLED'::scheduled_message_status,
      'EXPIRED'::scheduled_message_status
    )
    AND updated_at < NOW() - INTERVAL '24 hours'
    AND (
      dek_encrypted <> E'\\x00'::bytea
      OR message_content_encrypted <> E'\\x00'::bytea
      OR wa_me_link <> ''
    );

  GET DIAGNOSTICS v_shredded = ROW_COUNT;

  DELETE FROM inbound_webhook_events
  WHERE created_at < NOW() - INTERVAL '24 hours';

  RETURN v_shredded;
END;
$$;

-- ------------------------------------------------------------------------------
-- 3. Tier-2 Helper: Batched 90-Day Metadata Purge (LIMIT 5000 via idx_expires_at)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION run_tier2_metadata_purge(p_batch_limit INT DEFAULT 5000)
RETURNS INT
LANGUAGE plpgsql
AS $$
DECLARE
  v_deleted INT;
BEGIN
  PERFORM ensure_scheduled_message_events_partitions(3);
  PERFORM drop_expired_event_partitions(90);

  DELETE FROM scheduled_messages
  WHERE id IN (
    SELECT id
    FROM scheduled_messages
    WHERE expires_at < NOW()
    ORDER BY expires_at ASC
    LIMIT p_batch_limit
  );

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

-- ------------------------------------------------------------------------------
-- 4. Register Automated pg_cron Retention Schedules
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_has_cron BOOLEAN;
  v_jobid BIGINT;
BEGIN
  SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') INTO v_has_cron;
  IF NOT v_has_cron THEN
    RAISE NOTICE 'pg_cron extension is not installed; skipping retention cron registration.';
    RETURN;
  END IF;

  -- Tier 1 Hourly Crypto-Shred & 24h Inbound Webhook Purge
  SELECT jobid INTO v_jobid FROM cron.job WHERE jobname = 'retention-tier1-hourly';
  IF v_jobid IS NOT NULL THEN PERFORM cron.unschedule(v_jobid); END IF;
  PERFORM cron.schedule(
    'retention-tier1-hourly',
    '0 * * * *',
    $cron1$SELECT run_tier1_crypto_shred();$cron1$
  );

  -- Ephemeral Conversation State 15-Minute TTL Purge (every 5 minutes)
  SELECT jobid INTO v_jobid FROM cron.job WHERE jobname = 'retention-conversation-15m';
  IF v_jobid IS NOT NULL THEN PERFORM cron.unschedule(v_jobid); END IF;
  PERFORM cron.schedule(
    'retention-conversation-15m',
    '*/5 * * * *',
    $cron2$DELETE FROM conversation_states WHERE updated_at < NOW() - INTERVAL '15 minutes' OR expires_at < NOW();$cron2$
  );

  -- Tier 2 Daily 90-Day Option A Partition Drop & Batched Metadata Purge
  SELECT jobid INTO v_jobid FROM cron.job WHERE jobname = 'retention-tier2-daily';
  IF v_jobid IS NOT NULL THEN PERFORM cron.unschedule(v_jobid); END IF;
  PERFORM cron.schedule(
    'retention-tier2-daily',
    '0 3 * * *',
    $cron3$SELECT run_tier2_metadata_purge(5000);$cron3$
  );

  RAISE NOTICE 'Registered 4-Tier Data Retention pg_cron jobs (hourly Tier-1, 5m conversation TTL, daily Tier-2).';
EXCEPTION
  WHEN OTHERS THEN
    RAISE WARNING 'Unable to register pg_cron retention jobs: %.', SQLERRM;
END $$;
