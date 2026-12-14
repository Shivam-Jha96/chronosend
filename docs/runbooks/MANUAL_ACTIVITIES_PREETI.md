# Manual Activities Playbook — Preeti Choraria (`@Preeti123456`)

> **Repository:** `Shivam-Jha96/chronosend` (Chronosend Model C v4.4 HYBRID)  
> **Scope:** All remaining manual, external, and operational sign-off actions across **M0, M1, M2, M4, and S9/M5–M7 rollout**  
> **Status:** All M0–M4 code deliverables and M5–M7 Phase-2 code deliverables (PR `#65`, PR `#69`) are implemented and verified in CI (27 suites / 187 tests). Only the manual/external items below require human execution.

---

## Summary Checklist (In Recommended Execution Order)

| Priority | Track | GitHub Issue(s) | Owner / Co-Owner | Estimated Effort |
| :---: | :--- | :--- | :--- | :--- |
| **1** | GitHub Repo Branch Protection & Secret Scanning | `#47` | `@Preeti123456` + `@Shivam-Jha96` (repo admin) | 10 min |
| **2** | Meta Business Manager Verification & WABA Display Name | `#34`, `#46` | `@Preeti123456` + `@Shivam-Jha96` | 30 min (+1–3d Meta review) |
| **3** | Live Staging Infrastructure, PG16 DDL, Cloud KMS & Zero-Port Audit | `#34`, `#47` | `@Preeti123456` | 1–2 hrs |
| **4** | WABA Credentials, 5 `en_US` `UTILITY` Templates & Live Webhook Binding | `#46` | `@Preeti123456` | 30–45 min |
| **5** | M4 Live Observability, `k6` SLO Soak & 5% Canary -> GA Rollout | `#5` (post-merge ops) | `@Preeti123456` + `@Shivam-Jha96` | 1–2 hrs |
| **6** | S9 Hypercare & Phase-2 Feature Flag Activation (ADR-003 ratified) | `#48`, `#4` (ops activation) | `@Preeti123456` + `@Shivam-Jha96` | Post-M4 GA (14d soak) |

---

## 1. GitHub Repository Security & Branch Protection (`#47`)

1. **Verify `master` Branch Protection / Ruleset** *(coordinate with `@Shivam-Jha96` — requires GitHub repo Admin)*:
   - Go to **Settings -> Rules -> Rulesets** (or **Branches**) on `Shivam-Jha96/chronosend` -> target `master`:
     - Require a pull request before merging (**>= 1 approving review** + **Require review from Code Owners** via `.github/CODEOWNERS`).
     - Require all 4 CI status checks to pass:
       - `Build, Typecheck, Guardrails & Unit Tests`
       - `PostgreSQL 16 + pg_cron DDL, EXPLAIN ANALYZE & B-Tree Benchmark`
       - `M4 Option A Observability (promtool, amtool, Compose & Grafana Provisioning)`
       - `Analyze (javascript-typescript)` / `CodeQL`
     - Require conversation resolution before merging; disable force pushes and branch deletion.
2. **Enable GitHub Code Security Features** *(Settings -> Code security)*:
   - Turn on **Secret Scanning** + **Push Protection**.
   - Confirm **Dependabot alerts** and **Dependabot security updates** are active.
   - Review repository visibility (**Public vs Private**) before storing staging/prod domains or secrets.

---

## 2. Meta Business Manager Verification & WABA Kickoff (`#34` + `#46`)

*Start this immediately so Meta's 1–3 business day review runs in parallel with staging setup.*

1. **Meta Business Suite Verification (`#34`):**
   - Upload legal business registration documents, business address proof, and complete domain DNS TXT verification in Meta Business Suite.
   - Submit the official **Chronosend** WABA Display Name per Meta WhatsApp Commerce Policy.
   - Request phone number tier upgrade (`250/1k -> 10k messages/day`).
2. **Meta 2026 "AI Providers" Policy Positioning Checklist (`ADR-004` — Mandatory):**
   - Describe ChronoSend strictly as a **100% Deterministic B2C Scheduled Reminder & Operational Messaging Utility** (English command parser + interactive guided buttons + consent-gated `UTILITY` fallback).
   - **NEVER** use phrases like *"AI WhatsApp Assistant"*, *"Personal AI Agent"*, *"LLM Bot"*, or *"Generative AI Scheduler"* in Business Manager, App Review, or WABA profile copy — ChronoSend runs with **zero AI / zero external NLU** (enforced by CI in `scripts/check-v12-guardrails.mjs`).
   - Confirm no external AI/LLM API keys or prompt-training endpoints exist in staging/prod environment configs.
3. **Coordinate Sign-Off on `#34`:**
   - Confirm ratification of `docs/adr/002-dual-profile-hosting.md` (Lean VPS Cloudflare QUIC Tunnel default vs Enterprise AWS Terraform failover) and `docs/adr/004-zero-ai-deterministic-recognition-and-meta-policy.md`.

---

## 3. Provision Live Staging Infrastructure, KMS & Zero-Port Audit (`#47`)

1. **Provision Staging Compute & PostgreSQL 16 (`pg_cron >= 1.5`):**
   - **Lean VPS profile:** Run scripts under `infra/lean-vps/` (`cloudflared` outbound QUIC tunnel, UFW default-deny, Tailscale FIDO2 ACLs, PG16 + `pg_cron >= 1.5` + `pgBackRest`).
   - **OR Enterprise AWS profile:** Run `terraform plan` / `terraform apply` under `infra/terraform-aws/` (Private VPC, Aurora PG16, Cloud KMS CMK `alias/chronosend-dek`, ECS Fargate, ALB/WAFv2, SSM).
2. **Apply Database Migrations & Verify 10s Lease Reaper:**
   - Apply Phase-1 migrations in order against staging PostgreSQL 16:
     1. `packages/database/migrations/001_v4_4_core_schema.sql`
     2. `packages/database/migrations/002_pg_cron_reaper.sql`
     3. `packages/database/migrations/002b_retention_cron.sql`
   - *(When enabling Phase-2 M5–M7 features post-S9, also apply `003_m5_wall_clock_recurrence.sql`, `004_m6_platform_sessions.sql`, and `005_m7_saas_billing_and_batches.sql`.)*
   - Verify `pg_cron` 10s ticks:
     ```bash
     psql "$DATABASE_URL" -f infra/verification/test-pg-cron-10s.sql
     ```
3. **Bootstrap Cloud KMS & Encryption Secrets:**
   - Provision Cloud KMS CMK with alias `alias/chronosend-dek`.
   - Generate a 64-hex `PHONE_PEPPER` (32 random bytes) and store in KMS / Secrets Manager.
   - Generate `APP_DEK_MAP` (`v1`) using `scripts/bootstrap-app-dek.ts` and inject into staging environment secrets.
   - Verify `NODE_ENV=production` fails closed if `APP_DEK_MAP` is absent.
4. **Run External Zero-Port `nmap` Audit:**
   - From an external host, execute:
     ```bash
     bash infra/verification/verify-zero-ports.sh <staging-public-ip>
     ```
   - Confirm **0 open public TCP ports** on Lean VPS (or zero public port `22`/`5432` on AWS), and validate DNS A/AAAA + Cloudflare/ALB TLS certificate.
5. **Close `#47` & Move to `Done` on Project #2** once all 4 checks pass.

---

## 4. WABA Credentials, 5 `en_US` `UTILITY` Templates & Webhook Registration (`#46`)

1. **Provision Meta Secrets in Staging Secrets Manager:**
   - `WABA_PHONE_NUMBER_ID`
   - `WABA_PHONE_E164`
   - `META_SYSTEM_USER_TOKEN` (permanent token with `whatsapp_business_messaging` and `whatsapp_business_management`)
   - `META_APP_SECRET`
   - `META_VERIFY_TOKEN`
2. **Submit All 5 `en_US` `UTILITY` Templates in Meta Template Manager:**
   - `hybrid_notify_alice_v1` — 3 body params (`{{1}}` recipient, `{{2}}` message, `{{3}}` time) + 2 quick replies (`Edit Message`, `Cancel Schedule`)
   - `hybrid_dispatch_card_v1` — 2 body params (`{{1}}` recipient, `{{2}}` time) + **single trailing URL button** `https://wa.me/{{1}}` + quick reply (`I Sent It`)
   - `hybrid_escalation_v1` — 2 body params (`{{1}}` recipient, `{{2}}` time) + **single trailing URL button** `https://wa.me/{{1}}` + 2 quick replies (`Send via Bot Now`, `Already Sent`)
   - `scheduled_relay_v1` — 3 body params (`{{1}}` `Name (Masked Phone)`, `{{2}}` plaintext <= 500 chars, `{{3}}` sender first name) + quick reply (`STOP / Opt-Out`)
     - **Anti-Promotional `UTILITY` Review Note (`ADR-004`):** Provide operational, non-promotional sample values in Meta Template Manager (e.g., `{{1}}`: `Alice Sharma (+91-98XXX-12345)`, `{{2}}`: `Reminder: Dental appointment tomorrow at 10:00 AM`, `{{3}}`: `Alice`) so Meta classifies the template cleanly as `UTILITY` (`~$0.015/msg`) instead of `MARKETING`.
   - `scheduled_cancelled_v1` — 2 body params (`{{1}}` recipient, `{{2}}` scheduled time)
3. **Register & Verify Live Webhook:**
   - In Meta App Dashboard -> WhatsApp -> Configuration, set callback URL to `https://<staging-domain>/webhooks/whatsapp` and enter `META_VERIFY_TOKEN`.
   - Subscribe to webhook fields: **`messages`** and **`phone_number_quality_update`**.
   - Confirm `GET /webhooks/whatsapp` returns `200` with `hub.challenge`, and send a test WhatsApp message to verify signed `POST` ingestion, Step 0 user bootstrap, and `START`/`STOP` compliance flow.
4. **Close `#46` & `#34` (closing Milestones M0, M1, and M2!).**

---

## 5. M4 Live Observability, `k6` SLO Load Soak & 5% Canary -> GA Certification (`#5` Post-Merge Ops)

1. **Start Option A Self-Hosted Observability Stack on Staging:**
   ```bash
   docker compose -f infra/lean-vps/observability/docker-compose.observability.yml up -d
   ```
   - Confirm Prometheus (`127.0.0.1:9090`), Alertmanager (`127.0.0.1:9093`), Loki (`127.0.0.1:3100`), and Grafana OSS (`127.0.0.1:3001`) are accessible strictly over Tailscale (`tailscale0`) and NOT on public interfaces.
   - Verify Grafana dashboards `chronosend-m4-slos` and `chronosend-m4-finops` are receiving live scrape data from `api-gateway:3000/metrics` and `delivery-worker:9101/metrics`.
   - Configure real Alertmanager receiver webhooks (Slack / PagerDuty / Email) for **P1** (`WABACircuitBreakerTripped`, `DoubleSendAttemptBlocked`) and **P2** (`WABAQualityDegradingTrend`, `LeaseReaperHighChurn`) alerts.
2. **Execute Live `k6` SLO Benchmarks Against Staging:**
   - Run webhook ACK & receipt storm (`<= 50ms` ACK SLO):
     ```bash
     k6 run tests/load-k6/webhook-ack-and-receipt-storm.js
     ```
   - Run opt-out (`<= 5s` SLA) & `T0` dispatch (`<= 1s` SLO) soak:
     ```bash
     k6 run tests/load-k6/optout-and-t0-slo-soak.js
     ```
3. **Execute Controlled Production Rollout (5% Canary -> 25% -> 100% GA):**
   - Monitor `SOP-01`..`SOP-05` and `FINOPS-01` during 5% canary; verify `0.000%` double-send violations and `GREEN` WABA quality rating before promoting to 100% GA.

---

## 6. S9 Hypercare & Phase-2 Feature Flag Activation (`#48`, `#4`)

Per `ADR-004`, deterministic English slash commands (`/list`, `/schedule`, `/edit`, `/cancel`, `/timezone`, `/help`) are **enabled by default in Phase 1** (`ENABLE_PHASE2_SLASH_COMMANDS=true`) as part of the Zero-AI deterministic architecture, while wall-clock recurrence (`#4`, PR `#69`) remains **disabled by default** via `ENABLE_PHASE2_RECURRENCE=false`.

Before enabling wall-clock recurrence in production:
1. Complete the **14-day S9 Hypercare stability window** after M4 GA.
2. Confirm operational readiness against the ratified **M5 Recurrence Retention & Meta Privacy ADR** (`docs/adr/003-m5-recurrence-retention-privacy.md`) and apply migrations `003`–`005`.
3. Flip `ENABLE_PHASE2_RECURRENCE=true` in staging -> validate `/schedule --repeat`, recurring advance, and omnichannel portal flows end-to-end -> enable in production.
