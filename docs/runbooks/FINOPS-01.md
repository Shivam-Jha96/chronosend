# FINOPS-01: Bot Relay Fallback Rate Drift & KMS Unit-Economics Governance

- **Alert Covered:** `ChronosendFallbackRateDriftHigh` (**warning**) — defined in `infra/finops/prometheus-finops.rules`
- **Recording Rules:** `scheduler:bot_fallback_ratio_24h`, `scheduler:estimated_monthly_kms_calls`
- **Cost Baseline:** `infra/finops/cost_model_v4_4.md` (80% `$0.00` Personal P2P / 20% `$0.015` Bot Relay fallback)
- **Owner:** Platform FinOps / Product & SRE

---

## 1. Symptoms & Trigger Conditions
- `scheduler:bot_fallback_ratio_24h > 0.25` sustained for `15m` (baseline is `0.20`).
- Each percentage point above `20%` at 100k messages/month adds `1,000 × $0.015 = $15.00/mo` in Meta Utility template spend and risks breaching the `$481.20/mo` AWS 100k budget (`infra/finops/budget-alerts.tf` 75% / 90% alerts).

## 2. Immediate Triage
1. Open Grafana dashboard **Chronosend M4 — FinOps 80/20 Unit Economics**.
2. Inspect scheduled vs. personal-confirmed vs. fallback counts over the past 24h:
   ```promql
   sum(increase(scheduler_messages_scheduled_total[24h]))
   sum(increase(scheduler_personal_sends_confirmed_total[24h]))
   sum(increase(scheduler_bot_fallback_dispatched_total[24h]))
   scheduler:bot_fallback_ratio_24h
   ```
3. Check for `T0` UX or latency regressions (`SLO-1` `scheduler_t0_dispatch_latency_seconds`) causing senders to miss the `T0`..`T+10m` personal tap window:
   - Did `hybrid_dispatch_card_v1` (`T0`) or `hybrid_escalation_v1` (`T+3m`) fail to deliver?
   - Did senders tap `https://wa.me/{{1}}` but forget to tap `[✅ I Sent It]`?
4. Verify KMS call multiplier (`scheduler:estimated_monthly_kms_calls`) stays near `4.0x – 4.5x` per message (`~$2.20/mo` at 100k messages).

## 3. Mitigation & Containment
- If `T0` delivery latency caused missed confirmations, follow **SOP-04** to restore `T0 p95 <= 1,000ms`.
- If a small cohort of senders is intentionally relying 100% on Bot Relay, review their usage against the `5/24h` and `20/mo` quotas.
- Ensure zero S3/Cloudflare R2 storage resources exist (`npm run lint:v12-guard` passes).

## 4. Recovery & Closure
- Confirm `scheduler:bot_fallback_ratio_24h <= 0.25` over a rolling 24h window and verify AWS Budgets / Lean VPS spend remains within target unit economics.
