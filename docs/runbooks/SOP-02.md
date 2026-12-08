# SOP-02: Lease Reaper High Churn & Worker Lease Recovery

- **Alert Covered:** `LeaseReaperHighChurn` (**P2**)
- **Primary Metrics:** `scheduler_worker_lease_reclaimed_total` (`> 5` in `1h`), `scheduler_worker_lease_claims_total`
- **Owner:** On-Call SRE / Backend

---

## 1. Symptoms & Trigger Conditions
- `increase(scheduler_worker_lease_reclaimed_total[1h]) > 5` for `1m`.
- Indicates `delivery-worker` pods are crashing (`SIGKILL`/OOM), stalling on Meta Graph API timeouts beyond the 30-second lease window, or losing PostgreSQL connectivity mid-dispatch.

## 2. Immediate Triage
1. Check `delivery-worker` container health, restarts, and OOM events:
   - **Lean VPS:** `docker ps -a` / `journalctl -u chronosend-worker -n 200`
   - **AWS ECS:** Check stopped tasks in `chronosend-cluster` (`chronosend-delivery-worker`).
2. Inspect stuck or recently reclaimed jobs in PostgreSQL 16 (PII-free columns only):
   ```sql
   SELECT status, error_code, retry_count, COUNT(*)
   FROM scheduled_messages
   WHERE updated_at > NOW() - INTERVAL '2 hours'
     AND (status IN ('DISPATCHING', 'FAILED') OR retry_count > 0)
   GROUP BY status, error_code, retry_count
   ORDER BY COUNT(*) DESC;
   ```
3. Verify `pg_cron` 10-second reaper job and index plan (`infra/verification/test-pg-cron-10s.sql`):
   ```sql
   SELECT jobid, schedule, active FROM cron.job;
   ```
4. Check `scheduler_meta_api_latency_seconds` in Grafana for Graph API `> 25s` stalls.

## 3. Mitigation & Containment
- If workers are OOMing, inspect heap growth and cap `batchSize` in `HybridLifecycleEngine` (default `25`).
- If `pg_cron` is unavailable on managed PostgreSQL, ensure `ENABLE_ADVISORY_REAPER_FALLBACK=true` is enabled so `LeaseReaperFallbackLoop` (`pg_try_advisory_lock(440010)`) keeps reclaiming orphaned leases every 10 seconds.
- Verify jobs reaching `retry_count = max_retries` (`3`) transitioned cleanly to `FAILED` (`error_code = 'LEASE_RETRIES_EXHAUSTED'`) with zero `chk_retry_bounds` violations.

## 4. Recovery & Closure
- Confirm `rate(scheduler_worker_lease_reclaimed_total[15m]) == 0` and `DISPATCHING` queue age stays `< 30s`.
