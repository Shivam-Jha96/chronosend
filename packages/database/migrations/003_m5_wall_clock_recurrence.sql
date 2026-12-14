-- Migration 003: Milestone M5 Wall-Clock Recurrence & Single-Active-Row State Machine (FR-REC-01..04)
-- Preserves canonical 10-state scheduled_message_status enum (Erratum A.2 #3) and zero name hashes (BR-05).

ALTER TABLE scheduled_messages
  ADD COLUMN IF NOT EXISTS recurrence_rule VARCHAR(128),
  ADD COLUMN IF NOT EXISTS anchor_day_of_month SMALLINT,
  ADD COLUMN IF NOT EXISTS wall_clock_hour SMALLINT,
  ADD COLUMN IF NOT EXISTS wall_clock_minute SMALLINT,
  ADD COLUMN IF NOT EXISTS occurrence_index INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_occurrences INTEGER,
  ADD COLUMN IF NOT EXISTS recurrence_until_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_executed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS base_idempotency_key VARCHAR(128);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_recurrence_anchor_bounds'
  ) THEN
    ALTER TABLE scheduled_messages
      ADD CONSTRAINT chk_recurrence_anchor_bounds CHECK (
        anchor_day_of_month IS NULL OR (anchor_day_of_month BETWEEN 1 AND 31)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_recurrence_wall_clock_bounds'
  ) THEN
    ALTER TABLE scheduled_messages
      ADD CONSTRAINT chk_recurrence_wall_clock_bounds CHECK (
        (wall_clock_hour IS NULL AND wall_clock_minute IS NULL)
        OR (wall_clock_hour BETWEEN 0 AND 23 AND wall_clock_minute BETWEEN 0 AND 59)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_recurrence_occurrence_nonneg'
  ) THEN
    ALTER TABLE scheduled_messages
      ADD CONSTRAINT chk_recurrence_occurrence_nonneg CHECK (
        occurrence_index >= 0 AND (max_occurrences IS NULL OR max_occurrences >= 1)
      );
  END IF;
END $$;

ALTER TABLE scheduled_message_events
  ADD COLUMN IF NOT EXISTS event_type VARCHAR(32) NOT NULL DEFAULT 'STATE_TRANSITION';

CREATE INDEX IF NOT EXISTS idx_active_recurring_due
  ON scheduled_messages (scheduled_at ASC)
  WHERE recurrence_rule IS NOT NULL
    AND status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION');
