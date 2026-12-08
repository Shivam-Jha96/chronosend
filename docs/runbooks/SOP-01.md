# SOP-01: WABA Quality Degradation & Circuit Breaker Tripped

- **Alerts Covered:** `WABAQualityDegradingTrend` (**P2**), `WABACircuitBreakerTripped` (**P1**)
- **Primary Metrics:** `scheduler_waba_quality_state` (`0=GREEN, 1=YELLOW, 2=RED`), `scheduler_meta_errors_total{code=~"131051|131056"}`, `scheduler_opt_out_total`
- **Owner:** On-Call SRE / Platform Lead

---

## 1. Symptoms & Trigger Conditions
1. **P2 (`WABAQualityDegradingTrend`):** `scheduler_waba_quality_state == 0` (`GREEN`), while Meta error codes `131051`/`131056` or opt-outs grow `> 20%` across consecutive 15-minute windows for `45m`.
2. **P1 (`WABACircuitBreakerTripped`):** `scheduler_waba_quality_state >= 1` (`YELLOW` or `RED`) or `users.is_circuit_breaker_active = TRUE`. Bot Relay (`scheduled_relay_v1`) is automatically halted while `$0.00` Personal P2P `wa.me` mode stays active.

## 2. Immediate Triage (First 5 Minutes)
1. Open Grafana dashboard **Chronosend M4 — Production SLOs & Hybrid Lifecycle** (`http://127.0.0.1:3001` via Tailscale).
2. Inspect recent Meta status error spikes and opt-out tiers:
   ```promql
   sum by (code) (increase(scheduler_meta_errors_total[1h]))
   sum by (tier) (increase(scheduler_opt_out_total[1h]))
   ```
3. Check database circuit breaker state and recent opt-out volume (PII-free):
   ```sql
   SELECT COUNT(*) FILTER (WHERE is_circuit_breaker_active) AS tripped_users,
          COUNT(*) AS total_users
   FROM users;

   SELECT source, COUNT(*)
   FROM recipient_global_opt_outs
   WHERE opted_out_at > NOW() - INTERVAL '2 hours'
   GROUP BY source;
   ```
4. Query Loki (`{app="chronosend"}`) for `fbtrace_id` or spam-fingerprint quota blocks without inspecting PII.

## 3. Mitigation & Containment
- **Confirm Bot Relay is paused** (`is_circuit_breaker_active = TRUE`) so `delivery-worker` skips `scheduled_relay_v1` dispatch while `PERSONAL_ONLY` / `wa.me` deep links continue operating.
- Verify no single sender bypassed the `5/24h`, `20/month`, or `content_sha256` spam fingerprint gates (`anti-abuse.service.ts`).
- Check Meta Business Manager -> WhatsApp Manager -> Phone Numbers -> Quality Rating for template feedback or user-block reports.

## 4. Recovery & Closure
1. Wait until Meta Business Manager restores quality rating to `GREEN` and `WabaQualityMonitorService` observes `GREEN`.
2. Reset `is_circuit_breaker_active = FALSE` only after confirming spam/error root cause is resolved:
   ```sql
   UPDATE users SET is_circuit_breaker_active = FALSE, updated_at = NOW()
   WHERE is_circuit_breaker_active = TRUE;
   ```
3. Verify `scheduler_waba_quality_state == 0` and monitor `WABAQualityDegradingTrend` for 2 hours.
