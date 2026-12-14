# ADR-003: Milestone M5 Wall-Clock Recurrence Retention, Tier-1 Crypto-Shredding Reconciliation & Meta Privacy Invariants

- **Status:** Ratified
- **Date:** 2026-12-14
- **Milestone:** M5 (`#4` `[EPIC-05]` `FR-REC-01..04`, `BO-06`, `BR-08`)
- **Feature Gate:** `ENABLE_PHASE2_RECURRENCE=false` (default in Phase-1 production)
- **Supersedes / Extends:** Model C v4.4 HYBRID Core Retention Policy (`002b_retention_cron.sql`), ADR-002 (`Dual-Profile Hosting`)

## Context

Phase-1 one-shot scheduled messages in `scheduled_messages` transition through the canonical 10-state FSM (`PENDING | FAST_TRACK -> NOTIFIED -> AWAITING_CONFIRMATION -> DISPATCHING -> SENT_VIA_BOT | SENT_VIA_PERSONAL | EXPIRED | FAILED | CANCELLED`). Under Phase-1 retention (`002b_retention_cron.sql`), every terminal row undergoes Tier-1 crypto-shredding (`dek_encrypted = E'\x00'::bytea`, `message_content_encrypted = E'\x00'::bytea`, `wa_me_link = ''`) immediately upon `SENT_VIA_BOT` or within `<= 24h` for other terminal states, followed by Tier-2 metadata purge at `expires_at` (default 90 days).

Milestone M5 introduces **single-active-row wall-clock recurrence** (`FR-REC-01..04`). Without an explicit privacy & retention policy reconciliation, recurring series face four conflicts:
1. Immediate shredding on `SENT_VIA_BOT` would destroy the encrypted payload required for future occurrences.
2. Resting in `SENT_VIA_PERSONAL` or `EXPIRED` would cause `run_tier1_crypto_shred()` to wipe active series payloads within 24 hours.
3. Static `expires_at` (created_at + 90 days) would cause `run_tier2_metadata_purge()` to delete active monthly or yearly series.
4. Re-using static `idempotency_key` and `meta_message_id` UNIQUE columns would collide or suppress Meta template notifications on occurrence `>= 2`.

## Decision

1. **Active-Series Tier-1 24h Crypto-Shredding Exemption (`FR-REC-01`)**
   - While `recurrence_rule IS NOT NULL` and the single active row resides in a non-terminal state (`PENDING`, `FAST_TRACK`, `NOTIFIED`, `AWAITING_CONFIRMATION`, `DISPATCHING`), encrypted payload fields (`message_content_encrypted`, `dek_encrypted`, `wa_me_link`) remain intact and are **exempt** from Tier-1 24h crypto-shredding.
   - Upon completing an occurrence, the row atomically advances **in-place** back to `PENDING` (or `FAST_TRACK` if `next_scheduled_at - NOW() < 10m`) inside the same PostgreSQL transaction—never resting in a terminal `SENT_*` or `EXPIRED` state.
   - The canonical 10-state `scheduled_message_status` enum is **preserved unchanged** (`Erratum A.2 #3`). Lifecycle annotations (`RECURRENCE_ADVANCED`, `MISFIRED`, `SERIES_COMPLETED`) are recorded in `scheduled_message_events.event_type`.

2. **Immediate / `<= 24h` Terminal Crypto-Shredding Guarantee (`T-M5-02`)**
   - When a recurring series reaches its terminal condition (`COUNT` exhausted or next occurrence exceeds `UNTIL`), the completion transaction transitions the row to its terminal status (`SENT_VIA_BOT` or `SENT_VIA_PERSONAL`), emits `event_type = 'SERIES_COMPLETED'`, and—for `SENT_VIA_BOT`—**immediately** executes crypto-shredding (`dek_encrypted = E'\x00'::bytea`, `message_content_encrypted = E'\x00'::bytea`, `wa_me_link = ''`).
   - When a user or recipient terminates a series via `/cancel`, `Cancel Schedule` button, `STOP`, or `UNSUBSCRIBE <Name>`, the row transitions to `CANCELLED` and is crypto-shredded within `<= 24h` by `run_tier1_crypto_shred()`.

3. **Per-Occurrence Consent Re-Verification (`T-M5-03`)**
   - Consent is **never** cached across occurrences. Every recurring Bot Relay execution re-evaluates `recipient_consents.status = 'OPTED_IN' AND recipient_consents.opt_in_expires_at > NOW()` and `NOT EXISTS (recipient_global_opt_outs)` inside `claimBotRelayCasLease` SQL before claiming a lease.
   - If a recipient opts out or their 2-year consent expires mid-series, Bot Relay fails closed and cannot dispatch.

4. **`idempotency_key` Rotation & `meta_message_id` Reset (`T-M5-04`)**
   - On creation of a recurring series, `base_idempotency_key` stores the original `idempotency_key`.
   - On every in-place advance to `next_occurrence_index`:
     - `idempotency_key` is rotated to `${base_idempotency_key}:occ:${next_occurrence_index}` so downstream Meta template idempotency keys (`:notify`, `:dispatch`, `:escalate`) remain globally unique across occurrences.
     - `meta_message_id` is reset to `NULL` (with the completed occurrence's `wamid` archived in `scheduled_message_events.reason`).
     - Delivery timestamps (`notified_at`, `escalated_at`, `dispatched_at`, `personal_send_confirmed_at`), lease columns (`lease_owner`, `lease_timeout_at`), retry state (`retry_count = 0`, `next_retry_at = NULL`), and transient error fields (`error_code`, `error_message`, `fbtrace_id`) are cleared atomically.

5. **Tier-2 90-Day Sliding Metadata Window**
   - On creation of a recurring schedule and on every occurrence advance (or `/edit <id> time` re-anchor), `expires_at` is set to `next_scheduled_at + INTERVAL '90 days'` (using `GREATEST(expires_at, $scheduledAt + INTERVAL '90 days')` on edits).
   - Active monthly and yearly series therefore remain safely outside `run_tier2_metadata_purge()` until 90 days after their final scheduled occurrence.

6. **Transient Failure & Outage Survival (`FR-REC-04`, `T-M5-05`)**
   - Transient transport/worker failures that exhaust `max_retries` (e.g., Meta `503` or `LEASE_RETRIES_EXHAUSTED`) emit an immutable `MISFIRED` event and advance the active row to its next future occurrence instead of terminating the series.
   - Permanent compliance/opt-out/template errors still transition the row to terminal `FAILED` for Tier-1 shredding.
   - On worker startup and periodic safety ticks, `fastForwardOverdueRecurringSchedules` fast-forwards overdue recurring rows past `NOW()` with `MAX_FAST_FORWARD_STEPS = 10_000` (`T-M5-01`), emitting one `MISFIRED` audit event per skipped slot.

## Consequences

- **Positive:** Strictly 1 active row per recurring series (`FR-REC-01`), zero duplicate-row bloat, zero PII/payload retention after cancellation or series exhaustion, full Meta webhook idempotency per occurrence, and `0.0` min DST drift.
- **Negative / Operational:** `scheduled_messages` holds encrypted payload bytes for the lifetime of an active recurring series (bounded by user quotas and `COUNT`/`UNTIL`/cancel controls). Rollout remains gated behind `ENABLE_PHASE2_RECURRENCE=false` until S9 hypercare completes.
