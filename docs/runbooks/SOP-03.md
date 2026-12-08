# SOP-03: Double-Send Attempt Blocked (SLO-3 Guardrail)

- **Alert Covered:** `DoubleSendAttemptBlocked` (**P1**)
- **Primary Metric:** `scheduler_idempotency_conflicts_total{reason="already_confirmed_personal"}` (`> 0` in `5m`)
- **SLO Target:** **SLO-3: `0.000%` double-send violations**
- **Owner:** On-Call SRE + Backend Lead

---

## 1. Symptoms & Trigger Conditions
- `increase(scheduler_idempotency_conflicts_total{reason="already_confirmed_personal"}[5m]) > 0`.
- Means a `delivery-worker` listed a candidate at `T+10m` whose sender tapped `[✅ I Sent It]` concurrently, and the PostgreSQL CAS guard (`personal_send_confirmed_at IS NULL`) blocked the duplicate Bot Relay claim.
- **Note:** This alert confirms the CAS safety net *prevented* a double-send, **but** any occurrence must be audited to verify zero Meta outbound calls slipped through.

## 2. Immediate Triage
1. Audit `scheduled_message_events` for any message transitioning to both `SENT_VIA_PERSONAL` and `SENT_VIA_BOT` (must be `0` rows):
   ```sql
   SELECT message_id, array_agg(to_status ORDER BY created_at) AS states
   FROM scheduled_message_events
   WHERE created_at > NOW() - INTERVAL '24 hours'
   GROUP BY message_id
   HAVING 'SENT_VIA_PERSONAL' = ANY(array_agg(to_status))
      AND 'SENT_VIA_BOT' = ANY(array_agg(to_status));
   ```
2. Check for any messages where `personal_send_confirmed_at IS NOT NULL` and `meta_message_id IS NOT NULL` on a Bot Relay send:
   ```sql
   SELECT id, status, version, personal_send_confirmed_at, dispatched_at, meta_message_id
   FROM scheduled_messages
   WHERE personal_send_confirmed_at IS NOT NULL
     AND dispatched_at IS NOT NULL
     AND updated_at > NOW() - INTERVAL '24 hours';
   ```

## 3. Mitigation & Containment
- If both `SENT_VIA_PERSONAL` and `SENT_VIA_BOT` appear (**P0 incident**):
  1. Immediately pause Bot Relay (`UPDATE users SET is_circuit_breaker_active = TRUE;`).
  2. Inspect `claimBotRelayCasLease` and `confirmPersonalSend` SQL locks and `idempotency_key` / `biz_opaque_callback_data` logs.
- If `0` double-sends occurred (CAS guard blocked the race as designed):
  1. Confirm `scheduler_bot_fallback_dispatched_total` did not increment for the contested message ID.
  2. Check clock skew / NTP sync across `api-gateway`, `delivery-worker`, and PostgreSQL 16.

## 4. Recovery & Closure
- Document the race audit result in the incident log and verify NTP drift `< 50 ms` across all nodes.
