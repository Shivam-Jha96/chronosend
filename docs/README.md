# Chronosend (Model C v4.4 HYBRID) — Documentation Portal

> [!IMPORTANT]
> **Authoritative Execution Baseline:** **Model C v4.4 HYBRID** (`Chronosend Implementation Plan & Milestones v2.0`, `BRD-FRD-WAPP-SCHED-V2.0`, [docs/contracts/mock_reconciliation_v4_4.md](./contracts/mock_reconciliation_v4_4.md), and [infra/README.md](../infra/README.md)). Phase 1 runs purely on **PostgreSQL 16+ (`pg` + `pg_cron >= 1.5`)** and **Meta WhatsApp Business Cloud API `v22.0`** with **zero** Redis, BullMQ, `pg-boss`, Prisma, Baileys, or object storage (S3/R2).

Welcome to the **Chronosend Documentation Portal** — the authoritative navigational index for the **Model C v4.4 HYBRID** architecture, frozen M0–M4 contracts, ratified ADRs (`ADR-002`, `ADR-003`), Phase-2 M5–M7 omnichannel/recurrence/control-plane capabilities, operational/FinOps runbooks, dual-profile Zero-Trust infrastructure, and verification suites.

---

## 1. Authoritative Architecture & Core Guarantees

**Chronosend (Model C v4.4 HYBRID)** pairs **$0.00 personal peer-to-peer delivery** (via pre-generated `https://wa.me` deep links surfaced in interactive WhatsApp cards) with an **official, database-enforced, recipient-consent-gated Bot Relay fallback** (`scheduled_relay_v1`) over the **Meta WhatsApp Business Cloud API `v22.0`** (with 5 reconciled `en_US` `UTILITY` templates).

### Core Architectural Pillars (Phase 1 Baseline)
1. **Official Meta Cloud API `v22.0` + `$0.00` P2P Deep Links**:
   - **80/20 Hybrid Unit Economics**: ~80% of messages are sent at `$0.00` by the user via `https://wa.me/{E164}?text={Encoded}` deep links; ~20% fall back to official `UTILITY` template Bot Relay (`~$0.015/msg`) when unconfirmed at `T+10m`.
   - Plain-text UTF-8 messages (`<= 500` characters) only; multimedia pipelines (Cloudflare R2 / S3) and unofficial socket emulation (`@whiskeysockets/baileys`) are permanently retired and blocked by CI ([`scripts/check-v12-guardrails.mjs`](../scripts/check-v12-guardrails.mjs)).
2. **Pure PostgreSQL 16+ ACID 10-State FSM & 10s Lease Reaper**:
   - Zero Redis, zero BullMQ, zero `pg-boss`, zero Redlock, and zero Prisma in Phase 1.
   - Canonical **10-State `scheduled_message_status` FSM**: `PENDING`, `NOTIFIED`, `FAST_TRACK`, `AWAITING_CONFIRMATION`, `DISPATCHING`, `SENT_VIA_PERSONAL`, `SENT_VIA_BOT`, `FAILED`, `CANCELLED`, `EXPIRED`.
   - **Zero Double-Sends (`0.000%` SLO-3)** enforced via PostgreSQL optimistic Compare-And-Swap (`personal_send_confirmed_at IS NULL`, `version`), 30-second worker leases, bounded 10-second `pg_cron >= 1.5` Lease Reaper (Erratum A.2 `#7`, with `pg_try_advisory_lock(440010)` fallback), and Meta `biz_opaque_callback_data` (`idempotency_key`).
3. **Zero-Trust Cryptography, Blind Indexing & 4-Tier Retention**:
   - **Cloud KMS Single-Use 256-bit DEKs** (`alias/chronosend-dek`) + `AppDekKeyRing` (`APP_DEK_MAP`) using versioned native `BYTEA` AES-256-GCM ciphertexts (`[1B key_version | 12B IV | 16B tag | N]`).
   - Full 64-hex `HMAC-SHA256(PHONE_PEPPER, E164)` blind indexing for `< 0.1 ms` B-tree lookups with **zero** low-entropy name hash columns.
   - Explicit `finally { zeroizeBuffer(buf); }` RAM scrubbing and Pino nested wildcard PII redaction.
   - **4-Tier Data Retention**: Tier 1 `<= 24h` post-terminal payload shred (`E'\\x00'::bytea` + `wa_me_link = ''`, **SLO-6**), Tier 2 `90d` metadata purge, Tier 3 `30d` (`720h`) logs, Tier 4 `2y` statutory consent proof.
4. **Hard SQL Consent & `< 5s` Two-Tier Opt-Out (SLO-2)**:
   - SQL-gated `recipient_consents` and `recipient_global_opt_outs` checked pre-schedule and pre-dispatch.
   - Mandatory bare `STOP` global opt-out and RAM-only per-sender `UNSUBSCRIBE <Name>` (with `1/2/3` disambiguation) cascade-cancelling pending schedules in `< 5s`, backed by a Scoped WABA Circuit Breaker (`users.is_circuit_breaker_active`) and anti-abuse quotas (`5/24h`, `20/month`, `content_sha256` spam fingerprint).
5. **Dual Zero-Trust Hosting Profiles ([ADR-002](./adr/002-dual-profile-hosting.md))**:
   - **Lean VPS Profile (`$11.95–$27.80/mo`)**: Single-node Docker Compose with outbound Cloudflare QUIC Tunnel (`0` open public WAN ports) and Tailscale WireGuard Mesh VPN (`100.x.y.z` + FIDO2 MFA).
   - **Enterprise AWS Profile (`$180.00/mo` base)**: Multi-AZ VPC, ECS Fargate private tasks, Aurora PostgreSQL 16, TLS 1.3 ALB + WAFv2, KMS CMK, and AWS Budgets.
6. **M4 Option A Self-Hosted Observability (`EPIC-06`) & M5–M7 Phase-2 Capabilities**:
   - Self-hosted **Prometheus**, **Alertmanager**, **Loki + Promtail** (PII-scrubbed 30-day logs), and **Grafana OSS** (2 provisioned dashboards: Production SLOs & FinOps 80/20 Unit Economics).
   - **13 canonical M4 `scheduler_*` metrics** (+ `scheduler_recurrence_misfired_total` from M5) exposed on `api-gateway` (`/metrics`) and `delivery-worker` (`/metrics`), guarded by **4 SLO/safety alert rules**, **1 FinOps drift rule**, and **6 operational/FinOps runbooks** (+ `MANUAL_ACTIVITIES_PREETI.md`).
   - **Phase 2 (`M5`–`M7`, PR `#65`, `#69`)**: Feature-gated wall-clock recurrence & power-user slash grammar (`ENABLE_PHASE2_RECURRENCE=false`, `ENABLE_PHASE2_SLASH_COMMANDS=false`), hexagonal `IMessagingTransportAdapter` SDK, Tier-1 (`viber`, `discord`) and Tier-2 (`signal`, `line`, `imessage`) adapters, Universal Web Control Plane (`apps/web-dashboard`), Portal JWT/Bulk CSV/SSE API, and Stripe SaaS billing.

---

## 2. Active Repository Documentation Index

### 2.1 Root & Program Governance
| Document | Scope |
| :--- | :--- |
| [README.md](../README.md) | Monorepo overview, architecture diagram, milestones (`M0`–`M7`), and quickstart commands. |
| [Repository.md](../Repository.md) | Repository inventory, workspace layout, and engineering conventions. |
| [PROJECT.md](../PROJECT.md) | Program roadmap, milestone decomposition, and epic tracking. |
| [SECURITY.md](../SECURITY.md) | Security policy, vulnerability disclosure, cryptographic & Zero-Trust invariants. |

### 2.2 Architecture Decision Records (ADRs) & Frozen Contracts
| Document | Status | Scope |
| :--- | :--- | :--- |
| [adr/002-dual-profile-hosting.md](./adr/002-dual-profile-hosting.md) | **Ratified (`M0-T6`)** | Dual-Profile Zero-Trust Ingress hosting architecture (Lean VPS + Cloudflare QUIC Tunnel vs. AWS ECS Fargate + Aurora PG 16). |
| [adr/003-m5-recurrence-retention-privacy.md](./adr/003-m5-recurrence-retention-privacy.md) | **Ratified (`M5` / PR `#69`)** | Single-row wall-clock recurrence retention, Tier-1 crypto-shredding reconciliation, per-occurrence consent re-verification, `idempotency_key` rotation & 90-day sliding `expires_at`. |
| [adr/004-zero-ai-deterministic-recognition-and-meta-policy.md](./adr/004-zero-ai-deterministic-recognition-and-meta-policy.md) | **Accepted & Enforced in CI** | Complete removal of external NLU/AI (`0% AI`), English-only deterministic message recognition + default-on slash commands + 3-step Guided Wizard, Zero-AI CI guardrail, Meta 2026 "AI Providers" compliance & M6/M7 contingency triggers. |
| [contracts/mock_reconciliation_v4_4.md](./contracts/mock_reconciliation_v4_4.md) | **Frozen (`M0-T3`)** | Resolution of all 7 Appendix A.2 errata, 8 `MockAPI_Server` / Meta `v22.0` contract deltas (`6.1`–`6.8`; Delta `6.6` retired via `ADR-004`), and bounded 10s `pg_cron` Lease Reaper SQL. |

### 2.3 Operational, FinOps & Manual Ops Runbooks (`M4` / `EPIC-06`)
| Runbook | Alert Trigger / SLO | Severity | Remediation Scope |
| :--- | :--- | :--- | :--- |
| [SOP-01.md](./runbooks/SOP-01.md) | `WABAQualityDegradingTrend` (`>20%` 15m growth in `131051`/`131056` errors or opt-outs while `GREEN` for `45m`) & `WABACircuitBreakerTripped` (`scheduler_waba_quality_state >= 1` YELLOW/RED or `is_circuit_breaker_active = TRUE`) | **P2** / **P1** | Confirm Bot Relay (`scheduled_relay_v1`) is halted while `$0.00` Personal P2P `wa.me` remains active; triage Meta errors, opt-out spikes, and `anti-abuse.service.ts` gates; reset circuit breaker only after Meta restores `GREEN`. |
| [SOP-02.md](./runbooks/SOP-02.md) | `LeaseReaperHighChurn` (`increase(scheduler_worker_lease_reclaimed_total[1h]) > 5` for `1m`) | **P2** | Triage `delivery-worker` OOM/`SIGKILL` restarts and `> 25s` Meta Graph stalls; verify 10s `pg_cron` reaper (`cron.job`) or `ENABLE_ADVISORY_REAPER_FALLBACK=true` (`pg_try_advisory_lock(440010)`); cap `batchSize` and verify `LEASE_RETRIES_EXHAUSTED` transitions. |
| [SOP-03.md](./runbooks/SOP-03.md) | `DoubleSendAttemptBlocked` (`increase(scheduler_idempotency_conflicts_total{reason="already_confirmed_personal"}[5m]) > 0`) / **SLO-3 (`0.000%` double-sends)** | **P1** | Audit `scheduled_message_events` and `scheduled_messages` to verify CAS blocked the `T+10m` Bot Relay race with zero dual deliveries; escalate to **P0** circuit-breaker halt if any slip occurred; verify `< 50 ms` NTP drift. |
| [SOP-04.md](./runbooks/SOP-04.md) | **SLO-1** (`T0 <= 1,000ms p95`), **SLO-5** (Webhook Fast-ACK `<= 50ms p99`), **SLO-4** (`>= 99.99%` availability), Meta `429` / `130429` (`> 80 mps`) | **SLO / P1–P2** | Inspect `pg_stat_activity` lock waits and `T0` queue depth; confirm non-blocking `Retry-After` lease release in `recordBotRelayFailure`; tune `WORKER_POLL_INTERVAL_MS`/`batchSize`; verify ingress via `infra/verification/probe-latency.sh`. |
| [SOP-05.md](./runbooks/SOP-05.md) | **SLO-6** (Tier-1 Crypto-Shredding `<= 24h` post-terminal) & KMS / `App_DEK` decryption errors | **Security / P1** | Audit unshredded terminal rows (`E'\\x00'::bytea` + `wa_me_link = ''`), stale `inbound_webhook_events` (`> 24h`), and expired `conversation_states`; verify Promtail PII scrubbing and dual-version `APP_DEK_MAP` rotation safety. |
| [FINOPS-01.md](./runbooks/FINOPS-01.md) | `ChronosendFallbackRateDriftHigh` (`scheduler:bot_fallback_ratio_24h > 0.25` for `15m` vs. `0.20` baseline) | **Warning** | Investigate `T0` UX/latency regressions (`hybrid_dispatch_card_v1` / `hybrid_escalation_v1`), `$0.015/msg` Meta Utility spend drift against `$481.20/mo` 100k AWS budget, KMS call multiplier (`~4.5x`), and zero S3/R2 compliance. |
| [MANUAL_ACTIVITIES_PREETI.md](./runbooks/MANUAL_ACTIVITIES_PREETI.md) | External ops & sign-off checklist (`#34`, `#46`, `#47`, `#5`, `#48`) | **Ops Checklist** | Step-by-step manual execution guide for GitHub repo security, Meta BM/WABA verification, 5 template approvals, live staging/KMS provisioning, `k6` Canary -> GA rollout, and post-S9 Phase-2 flag activation. |

### 2.4 Infrastructure, FinOps, Testing & Channel Adapters
| Document | Scope |
| :--- | :--- |
| [infra/README.md](../infra/README.md) | Dual-profile Zero-Trust IaC guide (Lean VPS + AWS Terraform), verification scripts, and M4 observability stack. |
| [infra/finops/cost_model_v4_4.md](../infra/finops/cost_model_v4_4.md) | Reconciled Model C v4.4 HYBRID unit-economics ledger (80/20 split, KMS call math, 72.5%–79.1% savings). |
| [tests/README.md](../tests/README.md) | QA quickstart, Vitest execution, `k6` load testing, and `promtool` alert rule verification. |
| [tests/docs/TESTING_STRATEGY.md](../tests/docs/TESTING_STRATEGY.md) | Master Testing, QA & Benchmarking Strategy (`Macro-F1 >= 0.92`, `ECE <= 0.05`, SLO targets). |
| [tests/docs/FINAL_TEST_DESIGN.md](../tests/docs/FINAL_TEST_DESIGN.md) | Complete test case catalog across Phase 1 MVP, Phase 2 Omnichannel, and negative security vectors. |
| [tests/datasets/README.md](../tests/datasets/README.md) | Deterministic test vectors, 39-case DST dataset, NLU golden dataset, and MockAPI canonical payloads. |
| [adapters/README.md](../adapters/README.md) | Phase-1 & Phase-2 channel adapter architecture (`whatsapp-cloud-api`, `viber`, `discord`, `signal`, `line`, `imessage`, starter scaffolds) & `IChannelAdapter` contract. |

---

## 3. Historical Research, Pre-v4.4 Archive & External Google Drive Deliverables

> [!WARNING]
> **Historical Context Only:** The documents below capture earlier v1.2–v3.0 research, Microsoft Teams forensic analysis, and initial product/architecture drafts (`pg-boss`, Redis, Prisma, Baileys). They are preserved for historical traceability and are **superseded by Model C v4.4 HYBRID** in Sections 1 and 2.

### 3.1 External Google Drive Deliverables
> 📁 **Shared Google Drive Folder:** [**Refined Architecture & Preeti Recommendations**](https://drive.google.com/drive/folders/1ccvVj-GPDfzQr1SP7ZDHv-TKi2ZFc5cE) (Folder ID: `1ccvVj-GPDfzQr1SP7ZDHv-TKi2ZFc5cE`)

| Deliverable | External Links | Historical Scope |
| :--- | :--- | :--- |
| **Preeti's Recommendations & Summary (`REC-PREETI-SUMMARY-001`)** | [Google Doc](https://docs.google.com/document/d/1q0tzWkIbMMXOTNz4StZ-acAwl7iSTcAqXiqQjjYZY0Y/edit?usp=drivesdk) · [Drive MD](https://drive.google.com/file/d/1WYGa3TUXocQobcgeZ6L_Jv7yiJk05rms/view?usp=drivesdk) | 5-document synthesis, Baileys deprecation rationale, operational models A/B/C, Graph API error taxonomy, and quantitative SLAs. |
| **REA MS Teams Findings & Blueprint (`REA-M365-TEAMS-SCHED-002`)** | [Google Doc](https://docs.google.com/document/d/1ZbLMEipVlXDosNS30WQRYa5VmSXIB1C6XqvvKoRC-vA/edit?usp=drivesdk) · [Drive MD](https://drive.google.com/file/d/1a67LSozozafosVld8Yx9Dk5fTz2P-ysG/view?usp=drivesdk) | 7-layer MS Teams scheduling forensics (`48:drafts`, Cosmos DB `_etag` CAS, Service Bus `ScheduledEnqueueTimeUtc`, CAE/DLP pre-flight gates). |
| **Refined HLD & Target Stack v3.0 (`HLD-SCHED-REFINED-003`)** | [Google Doc](https://docs.google.com/document/d/14OxFhry9f7kfBpAs9OljzgKH2WovWqpwbckFfhigtLU/edit?usp=drivesdk) · [Drive MD](https://drive.google.com/file/d/1n7l6m1EafcueASZXv0jQqCa0JjcvCdV7/view?usp=drivesdk) | Pre-v4.4 HLD v3.0 delta-mapping matrix, 4-step pre-flight compliance gate, and Luxon wall-clock recurrence math. |
| **Infrastructure Architecture & Zero-Trust Blueprint** | [Google Doc](https://docs.google.com/document/d/1SD4jJ841wNVjGjXn0UzzU65fH2M7Jf5I9Nbuywqgiu0/edit) | Early Hetzner CPX21 vs. DO Droplet blueprint, Cloudflare Tunnels, Tailscale VPN, KMS envelope encryption, and blind indexing. |
| **Business & Functional Requirements (Pre-v4.4 BRD/FRD)** | [Google Doc](https://docs.google.com/document/d/1PjNencZ1ASDM4fRqWGSo6nxiiR1KnmmjQe62Jbx89gE/edit) | Early SMART business objectives (`BO-01`–`BO-09`), business rules (`BR-01`–`BR-06`), and functional modules (`FR-AUTH`–`FR-NET`). |

### 3.2 Local Archived Pre-v4.4 Planning Markdowns
The following legacy planning drafts are archived in [`conversations/509c36c6-11b3-438e-94fd-89af46ad744c/`](../conversations/509c36c6-11b3-438e-94fd-89af46ad744c/):
- [whatsapp_message_scheduler_master_plan.md](../conversations/509c36c6-11b3-438e-94fd-89af46ad744c/whatsapp_message_scheduler_master_plan.md) — Pre-v4.4 Master Technical Plan (HLD & LLD).
- [whatsapp_scheduler_brd_frd.md](../conversations/509c36c6-11b3-438e-94fd-89af46ad744c/whatsapp_scheduler_brd_frd.md) — Pre-v4.4 Business & Functional Requirements (BRD & FRD).
- [omnichannel_messaging_scheduler_plan.md](../conversations/509c36c6-11b3-438e-94fd-89af46ad744c/omnichannel_messaging_scheduler_plan.md) — Pre-v4.4 Omnichannel Scale-Out Architecture & Phase 2 adapter landscape.

---

## 4. Role-Based Reading Paths

Follow the curated v4.4 path for your role:

### 1. Backend & Platform Engineers
1. [README.md](../README.md) — Model C v4.4 HYBRID architecture diagram, pure PG 16+ guarantees, and workspace quickstart.
2. [docs/contracts/mock_reconciliation_v4_4.md](./contracts/mock_reconciliation_v4_4.md) — Frozen 10-state FSM, 7 Appendix A.2 errata, 8 Meta/MockAPI deltas, and bounded 10s Lease Reaper SQL.
3. [adapters/README.md](../adapters/README.md) — Official Meta Cloud API `v22.0` Phase 1 adapter & Phase 2 quarantine boundaries.
4. [Repository.md](../Repository.md) — Package boundaries (`packages/database`, `packages/crypto`, `packages/types`, `packages/temporal`).

### 2. SRE, Infrastructure & Security Engineers
1. [docs/adr/002-dual-profile-hosting.md](./adr/002-dual-profile-hosting.md) — Ratified Dual-Profile Zero-Trust Ingress decision.
2. [infra/README.md](../infra/README.md) — Lean VPS (`cloudflared`, Tailscale, UFW, PG16, M4 Observability) & AWS Terraform deployment + verification scripts.
3. [SECURITY.md](../SECURITY.md) — KMS single-use DEKs, `AppDekKeyRing`, `zeroizeBuffer()`, 64-hex blind index, and 4-Tier Retention.
4. Operational & FinOps Runbooks: [SOP-01](./runbooks/SOP-01.md) · [SOP-02](./runbooks/SOP-02.md) · [SOP-03](./runbooks/SOP-03.md) · [SOP-04](./runbooks/SOP-04.md) · [SOP-05](./runbooks/SOP-05.md) · [FINOPS-01](./runbooks/FINOPS-01.md).

### 3. QA & Test Engineers
1. [tests/README.md](../tests/README.md) — Vitest, `k6` load harnesses, and `promtool` alert rule verification quickstart.
2. [tests/docs/TESTING_STRATEGY.md](../tests/docs/TESTING_STRATEGY.md) — Quantitative SLAs (`Macro-F1 >= 0.92`, `ECE <= 0.05`, Webhook ACK `<= 50 ms p99`, `T0 <= 1,000 ms p95`).
3. [tests/docs/FINAL_TEST_DESIGN.md](../tests/docs/FINAL_TEST_DESIGN.md) — End-to-end test case catalog and negative security test design.
4. [tests/datasets/README.md](../tests/datasets/README.md) — Canonical v4.4 payloads, 39-case DST vectors, and NLU golden dataset.

### 4. Product & Program Leads
1. [PROJECT.md](../PROJECT.md) — Program milestones (`M0`–`M7`), epic decomposition, and delivery status.
2. [infra/finops/cost_model_v4_4.md](../infra/finops/cost_model_v4_4.md) — Reconciled 80/20 hybrid unit economics and AWS/VPS cost ceilings.
3. [docs/runbooks/FINOPS-01.md](./runbooks/FINOPS-01.md) — Bot Relay fallback drift governance (`<= 25%` threshold) and budget alerts.

---

## 5. Monorepo Organization & Code Layout

The repository follows Turborepo conventions for the active **Model C v4.4 HYBRID** baseline:

```text
chronosend/
├── .github/
│   ├── CODEOWNERS
│   ├── dependabot.yml                           # Automated dependency & GitHub Actions security updates
│   └── workflows/
│       ├── ci.yml                               # Guardrails, build, typecheck, Vitest suites & promtool checks
│       └── codeql.yml                           # Static security analysis (CodeQL)
│
├── apps/                                        # Application services
│   ├── api-gateway/                             # Fastify v5 ingress (/webhooks/whatsapp, slash grammar, /api/webhooks/:channelId, M7 Portal API/JWT/CSV/SSE, Stripe, /metrics)
│   ├── delivery-worker/                         # Pure PG 16 5-stage Hybrid Lifecycle, CAS lease & M5 recurrence advance + RAM zeroization + :9101/metrics
│   └── web-dashboard/                           # [M7 / EPIC-11] Universal Web Control Plane (calendar, Signal QR, bulk CSV SSE, SaaS billing, strict CSP)
│
├── adapters/                                    # Pluggable channel transport implementations
│   ├── README.md                                # Adapter architecture & Phase-1/Phase-2 transport catalog
│   ├── whatsapp-cloud-api/                      # [Phase 1 Active] Official Meta Cloud API v22.0 HTTP adapter + 5 en_US UTILITY templates
│   ├── viber/ · discord/                        # [M6 / EPIC-09] Phase-2 Tier-1 adapters (Viber HMAC-SHA256, Discord Ed25519)
│   ├── signal/ · line/ · imessage/              # [M7 / EPIC-10] Phase-2 Tier-2 bridges (signal-cli JSON-RPC, LINE Flex, BlueBubbles)
│   └── slack/ · telegram/ · webhook/            # [Phase 2+ Backlog] Starter adapter scaffolds
│
├── packages/                                    # Shared internal libraries
│   ├── types/                                   # Canonical 10-state FSM & plain-text contracts
│   ├── adapter-sdk/                             # IChannelAdapter / IMessagingTransportAdapter TypeScript interface & port
│   ├── adapter-registry/                        # Inversion-of-Control adapter manager
│   ├── adapter-test-kit/                        # Automated contract test suite
│   ├── database/                                # Pure PG 16+ pg pool, migrations (001/002/002b/003–005), LeaseReaper, recurrence-advance & 8 ACID/CAS repositories
│   ├── crypto/                                  # Cloud KMS single-use DEK envelope, AppDekKeyRing, blind indexing & zeroizeBuffer
│   ├── temporal/                                # Luxon timezone, DST & M5 wall-clock recurrence calculation engine
│   ├── logger/                                  # Pino structured logger & nested wildcard PII redactor
│   └── config/                                  # Zod-validated v4.4 & Phase-2 environment config
│
├── infra/                                       # Milestone M1 & M4 Infrastructure-as-Code (EPIC-14 / EPIC-06)
│   ├── README.md                                # IaC Architecture & Verification Guide
│   ├── lean-vps/                                # Lean VPS Zero-Trust Ingress Profile ($11.95–$27.80/mo)
│   │   ├── cloudflared/                         # Outbound QUIC tunnel (0 public WAN ports)
│   │   ├── tailscale/                           # Bastion-free admin via WireGuard 100.x.y.z + FIDO2
│   │   ├── hardening/                           # UFW default-deny & Linux sysctl hardening
│   │   ├── postgres/                            # PostgreSQL 16 + pg_cron >= 1.5 + local pgBackRest
│   │   ├── logging/                             # Promtail (PII redaction) + Loki (Tier-3 30-day / 720h retention)
│   │   └── observability/                       # M4 Option A: Prometheus, Alertmanager & Grafana OSS provisioned dashboards
│   ├── terraform-aws/                           # Enterprise AWS Terraform Profile ($180.00/mo)
│   │   ├── vpc.tf, security_groups.tf           # Multi-AZ VPC with isolated DB subnets
│   │   ├── kms.tf                               # Envelope CMK (alias/chronosend-dek) + key rotation
│   │   ├── rds_aurora.tf                        # Aurora PG 16 with pg_cron parameter group
│   │   ├── alb.tf, waf.tf                       # TLS 1.3 ALB + WAFv2 rate limiting on /webhooks/whatsapp
│   │   ├── ecs.tf, ssm.tf                       # Private Fargate tasks + SSM Session Manager
│   │   └── cloudwatch.tf                        # Tier-3 30-day log groups
│   ├── finops/                                  # Cost Modeling & Drift Governance
│   │   ├── budget-alerts.tf                     # AWS Budgets ($180 base, $481.20 100k tier @ 75%/90%)
│   │   ├── prometheus-finops.rules              # >25% fallback drift alert over 24h & KMS metrics
│   │   └── cost_model_v4_4.md                   # Reconciled unit-economics ledger (72.5%–79.1% savings)
│   └── verification/                            # Security & Performance Verification Scripts
│       ├── verify-zero-ports.sh                 # nmap -Pn -p- audit asserting 0 open public WAN ports
│       ├── probe-latency.sh                     # Anycast (<140ms) & Meta Graph peering (<15ms)
│       └── test-pg-cron-10s.sql                 # PostgreSQL 16 sub-minute 10s cron & advisory lock fallback
│
├── tests/                                       # Complete Testing & QA Suite (27 suites, 187 tests across workspace)
│   ├── m0-hygiene.test.ts                       # M0 baseline guardrails
│   ├── suites/                                  # Vitest suites (M1–M7, m2-m3-audit-remediation, m4-observability, m5-phase2-slash-grammar, m5-wall-clock-recurrence, m6-hexagonal-sdk-and-adapters, m7-control-plane-billing, m7-web-dashboard, FSM, MockAPI, NLU, security, DST)
│   ├── datasets/                                # Deterministic test vectors & golden dataset
│   ├── load-k6/                                 # Grafana k6 webhook & opt-out soak scripts
│   └── observability/                           # Prometheus alert rules & promtool test fixtures
│
├── docs/                                        # Documentation Portal (this directory)
│   ├── README.md                                # Authoritative Model C v4.4 HYBRID Documentation Portal
│   ├── adr/                                     # Ratified ADRs (002-dual-profile-hosting.md, 003-m5-recurrence-retention-privacy.md)
│   ├── contracts/                               # Frozen M0-T3 ADRs (mock_reconciliation_v4_4.md)
│   └── runbooks/                                # M4 Operational, FinOps & Manual Ops Runbooks (SOP-01..SOP-05, FINOPS-01, MANUAL_ACTIVITIES_PREETI)
│
├── conversations/                               # Archived pre-v4.4 planning drafts (historical context)
├── scripts/                                     # Guardrail (`check-v12-guardrails.mjs`), Kanban & document scripts
├── tools/                                       # Developer velocity tooling (create-adapter CLI)
├── PROJECT.md                                   # Monorepo Roadmap & Milestone Decomposition
├── Repository.md                                # Workspace Inventory & Conventions
└── SECURITY.md                                  # Security Policy & Cryptographic Invariants
```

> **Retired V1.2 Disclaimer:** Legacy directories `apps/scheduler-feeder`, `adapters/whatsapp-baileys`, `packages/queue`, and Prisma (`packages/database/prisma`) have been permanently purged from the repository. All background polling is replaced by PostgreSQL 16+ `pg_cron >= 1.5` and pure CAS leases. Cloudflare R2 / AWS S3 media pipelines (`EPIC-12`) are permanently retired (`$0.00` OpEx).

---

## 6. Documentation Maintenance Guidelines

- **Portability:** Maintain relative links within `docs/` and across the monorepo. Never commit absolute filesystem paths (`file:///C:/...`).
- **Frozen & Ratified ADRs:** Do not alter frozen protocol schemas in [docs/contracts/mock_reconciliation_v4_4.md](./contracts/mock_reconciliation_v4_4.md) or ratified decisions in [docs/adr/002-dual-profile-hosting.md](./adr/002-dual-profile-hosting.md) and [docs/adr/003-m5-recurrence-retention-privacy.md](./adr/003-m5-recurrence-retention-privacy.md) without a superseding ADR.
- **Guardrails & Verification:** After updating documentation or runbooks, verify zero broken relative links and run `node scripts/check-v12-guardrails.mjs`.
