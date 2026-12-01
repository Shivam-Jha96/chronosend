-- ==============================================================================
-- 002_pg_cron_reaper.sql
-- Model C v4.4 HYBRID — Production 10-Second Bounded Lease Reaper (EPIC-04 / #39)
--
-- Enforces Erratum A.2 #7:
--   - Uses bounded CASE expressions so exhausted leases transition to FAILED
--     without ever incrementing `retry_count` past `max_retries` (chk_retry_bounds).
--   - Uses `idx_lease_reaper` partial index (`status = 'DISPATCHING' AND lease_timeout_at IS NOT NULL`).
--   - Gracefully degrades when `pg_cron >= 1.5` is restricted (workers fall back
--     to leader-elected `pg_try_advisory_lock(440010)`).
-- ==============================================================================

DO $$
DECLARE
  v_cron_version TEXT;
  v_major INT;
  v_minor INT;
  v_existing_jobid BIGINT;
BEGIN
  SELECT extversion
    INTO v_cron_version
    FROM pg_extension
   WHERE extname = 'pg_cron';

  IF v_cron_version IS NULL THEN
    RAISE NOTICE 'pg_cron extension is not installed; skipping 10s cron registration (use advisory lock 440010 fallback).';
    RETURN;
  END IF;

  v_major := split_part(v_cron_version, '.', 1)::INT;
  v_minor := split_part(v_cron_version, '.', 2)::INT;

  IF v_major < 1 OR (v_major = 1 AND v_minor < 5) THEN
    RAISE NOTICE 'pg_cron version % < 1.5 does not support sub-minute scheduling; use advisory lock 440010 fallback.', v_cron_version;
    RETURN;
  END IF;

  -- Idempotently remove any existing job with the same name
  SELECT jobid INTO v_existing_jobid FROM cron.job WHERE jobname = 'lease-reaper-10s';
  IF v_existing_jobid IS NOT NULL THEN
    PERFORM cron.unschedule(v_existing_jobid);
  END IF;

  -- Register canonical Erratum A.2 #7 Bounded 10-Second Lease Reaper
  PERFORM cron.schedule(
    'lease-reaper-10s',
    '10 seconds',
    $reaper$
      UPDATE scheduled_messages
      SET
        status = CASE
          WHEN retry_count + 1 < max_retries THEN 'AWAITING_CONFIRMATION'::scheduled_message_status
          ELSE 'FAILED'::scheduled_message_status
        END,
        retry_count = CASE
          WHEN retry_count < max_retries THEN retry_count + 1
          ELSE retry_count
        END,
        lease_owner = NULL,
        lease_timeout_at = NULL,
        error_code = CASE
          WHEN retry_count + 1 >= max_retries AND error_code IS NULL THEN 'LEASE_RETRIES_EXHAUSTED'
          ELSE error_code
        END,
        updated_at = NOW()
      WHERE status = 'DISPATCHING'
        AND lease_timeout_at IS NOT NULL
        AND lease_timeout_at < NOW();
    $reaper$
  );

  RAISE NOTICE 'Registered pg_cron job lease-reaper-10s (10 seconds) successfully.';
EXCEPTION
  WHEN OTHERS THEN
    RAISE WARNING 'Unable to schedule pg_cron lease-reaper-10s: %. Worker fallback pg_try_advisory_lock(440010) will handle lease reclamation.', SQLERRM;
END $$;
