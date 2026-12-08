# SOP-04: Webhook Fast-ACK Latency, Pool Saturation & Meta 429 Storms

- **SLOs Covered:** **SLO-1** (`T0 <= 1,000ms p95`), **SLO-5** (Webhook Fast-ACK `<= 50ms p99`), **SLO-4** (`>= 99.99%` availability)
- **Primary Metrics:** `scheduler_t0_dispatch_latency_seconds_bucket`, `scheduler_meta_api_latency_seconds_bucket`, `scheduler_meta_errors_total{code=~"130429|131056|429"}`
- **Owner:** On-Call SRE

---

## 1. Symptoms & Trigger Conditions
- Webhook `POST /webhooks/whatsapp` p99 exceeds `50ms` (or `T0` dispatch drift p95 exceeds `1,000ms`), typically during top-of-the-hour (`:00`) spikes or Meta receipt storms.
- Elevated `HTTP 429` (`Retry-After`) or Meta Graph error `130429` (rate limit exceeding `80 mps` / `4,800 rpm`).

## 2. Immediate Triage
1. Check PostgreSQL 16 active connections and lock waits:
   ```sql
   SELECT state, wait_event_type, wait_event, COUNT(*)
   FROM pg_stat_activity
   WHERE datname = current_database()
   GROUP BY state, wait_event_type, wait_event;
   ```
2. Verify `inbound_webhook_events` deduplication table size and `T0` queue depth:
   ```sql
   SELECT status, COUNT(*) FROM scheduled_messages
   WHERE status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION', 'DISPATCHING')
   GROUP BY status;
   ```
3. Check `scheduler_meta_api_latency_seconds` and `scheduler_meta_errors_total` in Grafana.

## 3. Mitigation & Containment
- **Meta `429 Retry-After`:** Confirm `recordBotRelayFailure` is releasing leases immediately (`lease_owner = NULL`) and setting `next_retry_at = NOW() + retryAfterSeconds` without blocking worker loops.
- **PostgreSQL Pool Saturation:** Scale stateless `api-gateway` / `delivery-worker` cautiously within PG `max_connections` limits (`pg` pool stays bounded per instance) and verify `idx_lease_reaper` / `idx_scheduled_due` indexes are used (zero Seq Scans).
- **Top-of-Hour `:00` Burst:** Lower `WORKER_POLL_INTERVAL_MS` (e.g., `1000ms`) or raise worker `batchSize` if `T0` drift exceeds `1,000ms`.

## 4. Recovery & Closure
- Re-run `infra/verification/probe-latency.sh` against ingress and verify Webhook ACK `p99 <= 50ms` and `T0` dispatch `p95 <= 1,000ms`.
