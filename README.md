<div align="center">

# Chronosend — Model C v4.4 HYBRID

**Official Meta WhatsApp Cloud API `v22.0` Message Scheduling Platform**  
*Zero-cost `wa.me` P2P delivery + Consent-gated Bot Relay fallback, powered purely by PostgreSQL 16+ ACID state machines.*

[![Architecture](https://img.shields.io/badge/Architecture-Model_C_v4.4_HYBRID-0F766E?style=flat-square)](#architecture-overview)
[![Meta Cloud API](https://img.shields.io/badge/Meta_Cloud_API-v22.0-1877F2?style=flat-square&logo=meta&logoColor=white)](#architecture-overview)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16%2B_Pure_ACID-336791?style=flat-square&logo=postgresql&logoColor=white)](#core-architectural-guarantees)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.0.2-3178C6?style=flat-square&logo=typescript&logoColor=white)](#monorepo-layout)
[![Turborepo](https://img.shields.io/badge/Monorepo-Turborepo-EF4444?style=flat-square&logo=turborepo&logoColor=white)](#monorepo-layout)
[![Tests](https://img.shields.io/badge/Vitest-17_Suites_%7C_114_Tests-16A34A?style=flat-square&logo=vitest&logoColor=white)](#quickstart--verification)

[Overview](#architecture-overview) •
[Guarantees](#core-architectural-guarantees) •
[Milestones](#program-milestones) •
[Monorepo Layout](#monorepo-layout) •
[Quickstart](#quickstart--verification) •
[Documentation](#reference-documentation)

</div>

---

## Architecture Overview

**Chronosend (Model C v4.4 HYBRID)** combines **$0.00 personal peer-to-peer delivery** (via pre-generated `https://wa.me` deep links surfaced in interactive WhatsApp cards) with an **official, database-enforced, recipient-consent-gated Bot Relay fallback** (`scheduled_relay_v1`) over Meta Cloud API `v22.0`.

```mermaid
flowchart LR
  Meta["Meta Cloud API v22.0<br/>(WABA / MockAPI_Server)"] -->|"GET/POST /webhooks/whatsapp<br/>raw-body HMAC + <=50ms ACK"| GW["apps/api-gateway<br/>(Fastify v5)"]
  GW -->|"Step 0 Auth · Consent · Opt-Out<br/>Quotas · NLU · In-Chat Router"| PG[("PostgreSQL 16+<br/>10-State FSM · pg_cron 10s<br/>Partial Indexes · CAS Leases")]
  GW <-->|"Single-Use 256-bit DEKs<br/>AppDekKeyRing · Blind Index"| KMS["packages/crypto<br/>(Cloud KMS + RAM Zeroize)"]
  PG -->|"T-10m · T0 · T+3m · T+10m<br/>Atomic CAS Claim"| Worker["apps/delivery-worker<br/>(HybridLifecycleEngine)"]
  Worker <-->|"Transient RAM Decrypt<br/>finally zeroizeBuffer()"| KMS
  Worker -->|"5 Reconciled en_US<br/>UTILITY Templates"| Adapter["adapters/whatsapp-cloud-api"]
  Adapter --> Meta
```

---

## Core Architectural Guarantees

| Pillar | Guarantee (Phase 1 MVP) |
| :--- | :--- |
| **Zero Double-Sends (`0.000%` P0 SLO)** | Enforced via PostgreSQL 16+ atomic Compare-And-Swap (`personal_send_confirmed_at IS NULL`, optimistic `version`), 30s worker leases, bounded 10s `pg_cron` Lease Reaper (Erratum A.2 `#7`), and Meta `biz_opaque_callback_data` (`idempotency_key`). |
| **Pure PostgreSQL 16+ Runtime** | Zero Redis, zero BullMQ, zero `pg-boss`, zero Redlock, and zero Prisma in Phase 1. All durable state, partial-index scheduling, and multi-pod webhook/conversation buffers live in PostgreSQL 16+ (`pg`, `pg_cron >= 1.5`, `pgcrypto`, `uuid-ossp`). |
| **Zero-Trust Privacy & Zero Name Hashes** | Single-use 256-bit DEKs wrapped by Cloud KMS KEK, versioned native `BYTEA` AES-256-GCM ciphertexts, full 64-hex `HMAC-SHA256(PHONE_PEPPER, E164)` blind indexes, **zero** low-entropy name hashes, Pino nested wildcard log redaction, and 4-Tier Retention (`<= 24h` shred via `E'\\x00'::bytea` + `wa_me_link = ''`, `90d` metadata, `30d` logs, `2y` consent proof). |
| **Hard Consent & `< 5s` Two-Tier Opt-Out** | Plain-text UTF-8 `<= 500` characters only (multimedia permanently retired). SQL-gated `recipient_consents` and `recipient_global_opt_outs`, RAM-only per-sender `UNSUBSCRIBE <Name>` with `1/2/3` disambiguation, mandatory bare `STOP`, and Scoped WABA Circuit Breaker. |

> [!NOTE]
> **Retired V1.2 Artifacts**: `adapters/whatsapp-baileys`, `apps/scheduler-feeder`, `packages/queue`, Prisma (`@prisma/client`), Redis/BullMQ, `pg-boss`, and Cloudflare R2 media pipelines are permanently removed and blocked by CI (`scripts/check-v12-guardrails.mjs`).

---

## Program Milestones

| Milestone | Window | Scope | Status |
| :--- | :--- | :--- | :--- |
| **`M0`** | `S0` (W1–W2) | V1.2 purge, MockAPI reconciliation ADR, CI guardrails, ADR-002 ratified (`#34` external Meta BM ops pending) | ✅ **Complete** *(ops on `#34`)* |
| **`M1`** | `S1`–`S2` (W3–W6) | Dual-Profile Zero-Trust IaC & FinOps (`EPIC-14`), KMS/BYTEA/Pino/4-Tier Retention (`EPIC-13`), PG 16 Core DDL & 10s `pg_cron` Reaper (`EPIC-04-DDL`) | ✅ **Complete** |
| **`M2`** | `S3`–`S4` (W7–W10) | Meta Cloud API `v22.0` + 5 `en_US` Utility Templates + Scoped Circuit Breaker (`#6`), Step 0 Identity Bootstrap (`#1`), Hard Consent Gate, `< 5s` Opt-Out & Anti-Abuse Quotas (`#15`) | ✅ **Implemented & Hardened (PR `#41`, `#49`)** |
| **`M3`** | `S5`–`S6` (W11–W14) | Volatile-RAM NLU Schedule Creation (`#12`), Phase-1 Keyword & Interactive Button Router (`#2`), 5-Stage Hybrid Lifecycle & Atomic CAS Lease Engine (`#3`) | ✅ **Implemented & Hardened (PR `#41`, `#49`)** |
| **`M4`** | `S7`–`S8` (W15–W18) | Option A Self-Hosted Observability Stack (Prometheus `v2.55.1`, Alertmanager `v0.27.0`, Loki `3.1.1`, Grafana OSS `11.3.1` with SLO & FinOps dashboards), 13 `scheduler_*` metrics across `api-gateway` (`:3000/metrics`) & `delivery-worker` (`:9101/metrics`), 4 SLO alerts + FinOps drift rules, 6 runbooks (`SOP-01`..`SOP-05`, `FINOPS-01`), `k6` soak scripts & CI observability gate *(external `5%` Canary → `100%` GA live WABA rollout pending on `#5`)* | 🚀 **Implemented (PR `#61`)** |
| **`S9` & `M5`–`M7`** | `S9`–`S16` | Hypercare (`S9`) & Phase 2: Wall-Clock Recurrence (`#4`), Slash Grammar, Hexagonal SDK (`#7`), Viber/Discord/Signal/LINE/iMessage (`#8`, `#9`), Next.js Dashboard & Stripe SaaS (`#10`) | 🗓️ Planned |

---

## Monorepo Layout

### Active Phase 1 Workspaces

| Layer | Workspace | Responsibility |
| :--- | :--- | :--- |
| **Apps** | `apps/api-gateway` | Fastify v5 ingress: `GET/POST /webhooks/whatsapp` (raw-body HMAC + 300s replay + dedup + `<= 50 ms` ACK), Step 0 auth, two-tier opt-out, anti-abuse quotas, WABA quality monitor, NLU client, in-chat router, `/metrics`. |
| **Apps** | `apps/delivery-worker` | `HybridLifecycleEngine`: `T-10m`, `T0`, `T+3m` (atomic `escalated_at`), and `T+10m` (`EXPIRED` vs. Atomic CAS Lease Claim joining `users`), transient RAM decryption + `finally` `zeroizeBuffer()`, terminal crypto-shredding, `LeaseReaperFallbackLoop`. |
| **Adapters** | `adapters/whatsapp-cloud-api` | Official Meta Cloud API `v22.0` HTTP adapter (`biz_opaque_callback_data`, `wamid`, `MetaApiError`, quality polling) + all 5 reconciled `en_US` `UTILITY` templates. |
| **Packages** | `packages/database` | PostgreSQL 16+ `pg` pool, migrations (`001`, `002`, `002b`), advisory-lock lease reaper (`440010`), and 6 ACID/CAS repositories (`users`, `webhook-events`, `conversation-states`, `consents`, `schedules`, `hybrid-engine`). |
| **Packages** | `packages/crypto` | Cloud KMS single-use DEK envelope encryption, `AppDekKeyRing`, 64-hex `HMAC-SHA256` blind indexing, `content_sha256`, and `zeroizeBuffer`. |
| **Packages** | `packages/types`, `adapter-sdk`, `adapter-registry`, `adapter-test-kit`, `temporal`, `logger`, `config` | 10-state FSM & plain-text contracts, hexagonal transport port & IoC registry, Luxon DST/recurrence math, Pino PII-redacting logger, Zod environment validation. |
| **Infra** | `infra/` | Dual-profile IaC: Lean VPS (`cloudflared`, Tailscale, UFW, PG16, Loki) & Enterprise AWS Terraform (VPC, KMS, Aurora PG16, ALB/WAF, ECS, Budgets, FinOps). |

<details>
<summary><strong>Expand full repository directory tree</strong></summary>

```text
chronosend/
├── package.json                                 # Root Turborepo & npm workspaces scripts
├── turbo.json                                   # Task pipeline (build, typecheck, test, clean)
├── .env.example                                 # Model C v4.4 HYBRID environment template
├── .github/
│   ├── workflows/ci.yml                         # CI: verify (npm audit, guardrails, build, typecheck, tests), verify-postgres-16, verify-observability
│   ├── workflows/codeql.yml                     # CodeQL SAST (javascript-typescript, security-extended)
│   └── dependabot.yml                           # Grouped weekly npm & GitHub Actions dependency updates
│
├── apps/
│   ├── api-gateway/                             # Fastify v5 webhook ingress, auth, opt-out, NLU, router & /metrics
│   ├── delivery-worker/                         # 5-stage Hybrid Lifecycle & CAS lease engine + RAM zeroization
│   └── web-dashboard/                           # [Phase 2 / M7 / EPIC-11] Quarantined dashboard shell
│
├── adapters/
│   ├── whatsapp-cloud-api/                      # [Phase 1 Active] Official Meta Cloud API v22.0 + 5 UTILITY templates
│   ├── viber/ · discord/                        # [Phase 2 / M6 / EPIC-09] Quarantined
│   └── slack/ · telegram/ · webhook/            # [Phase 2+ Backlog] Quarantined
│
├── packages/
│   ├── types/                                   # Canonical 10-state FSM & plain-text contracts
│   ├── adapter-sdk/                             # IChannelAdapter port & capabilities
│   ├── adapter-registry/                        # Dynamic IoC adapter registry
│   ├── adapter-test-kit/                        # Adapter contract test suite
│   ├── database/                                # PG 16+ pg pool, migrations, lease reaper & 6 ACID/CAS repositories
│   ├── crypto/                                  # Cloud KMS envelope encryption, AppDekKeyRing & zeroizeBuffer
│   ├── temporal/                                # Timezone inference & Phase-2 recurrence math
│   ├── logger/                                  # Pino structured logger & nested wildcard PII redactor
│   └── config/                                  # Zod-validated v4.4 environment config
│
├── infra/
│   ├── README.md                                # M1 IaC, Dual Hosting Profiles & Verification Guide
│   ├── lean-vps/                                # Lean VPS Zero-Trust Profile ($11.95–$27.80/mo) + observability/ (Prometheus, Alertmanager, Grafana OSS)
│   ├── terraform-aws/                           # Enterprise AWS Terraform Profile ($180.00/mo)
│   ├── finops/                                  # Budget alerts, Prometheus FinOps rules & cost_model_v4_4.md
│   └── verification/                            # verify-zero-ports.sh, probe-latency.sh, test-pg-cron-10s.sql

├── tests/
│   ├── m0-hygiene.test.ts                       # M0 baseline verification suite
│   ├── suites/                                  # M1–M4 specs (IaC/DDL, Meta/Auth, Hybrid Engine, Audit Remediation, Observability, FSM, NLU, DST)
│   ├── datasets/                                # Deterministic test vectors & golden dataset
│   ├── load-k6/                                 # Grafana k6 webhook & opt-out soak scripts
│   └── observability/                           # Prometheus alert rules & promtool fixtures

├── docker/                                      # PostgreSQL 16 + pg_cron Dockerfile & docker-compose.yml (--profile mock, --profile observability)
├── scripts/                                     # CI guardrail scanner, Kanban automation & doc builders
├── tools/                                       # create-adapter CLI & shared TypeScript configs
└── docs/
    ├── adr/002-dual-profile-hosting.md          # Ratified ADR-002: Dual-Profile Zero-Trust Hosting
    ├── contracts/mock_reconciliation_v4_4.md    # Frozen M0-T3 ADR (7 Errata + 8 MockAPI deltas)
    ├── runbooks/                                # Operational & FinOps SOPs (SOP-01..SOP-05, FINOPS-01)
    └── README.md                                # Historical & Master Documentation Portal
```

</details>

---

## Quickstart & Verification

### 1. Prerequisites
* **Node.js** `>= 20.0.0` (Node 22 LTS recommended) & **npm** `>= 10.0.0`
* **Docker** *(optional)* — for local PostgreSQL 16 + `pg_cron` and isolated `MockAPI_Server`

### 2. Install, Lint, Build & Test
```bash
cp .env.example .env
npm install
npm run lint:v12-guard
npm run build
npm run typecheck
npm test
```

### 3. Targeted Milestone Verification Suites
> Root `package.json` runs `typescript ^7.0.2`, `vitest ^5.1.2`, `turbo ^2.11.13`, `@types/node ^26.6.11`, and `npm@11.11.0` (`packages/logger` uses `pino ^10.4.0`). Current suite total: **17 Suites | 114 Tests** (`112` unit/contract tests passing offline + `2` live PostgreSQL 16 + `pg_cron` DDL/benchmark tests passing in CI `verify-postgres-16`).

```bash
# M1: IaC, FinOps & PostgreSQL 16 DDL / Reaper / Retention
npx vitest run tests/suites/m1-iac-and-finops.spec.ts tests/suites/m1-ddl-reaper-retention.spec.ts

# M2: Meta Cloud API v22.0, Webhook HMAC/Replay, Auth, Two-Tier Opt-Out, Quotas & Circuit Breaker
npx vitest run adapters/whatsapp-cloud-api/tests/cloud-api.spec.ts tests/suites/m2-meta-auth-compliance.spec.ts

# M3: PostgreSQL ACID/CAS Repositories, 5-Stage Hybrid Lifecycle, N=10 CAS Race, RAM Zeroization & M2/M3 Audit Remediation (8 tests, PR #49)
npx vitest run packages/database/tests/repositories.spec.ts tests/suites/m3-nlu-routing-hybrid-engine.spec.ts tests/suites/m2-m3-audit-remediation.spec.ts

# M4: Option A Observability Metrics, Alert Rules & Runbook Contracts (4 tests, PR #61)
npx vitest run tests/suites/m4-observability.spec.ts
```

### 4. Local Docker Infrastructure (PostgreSQL 16 + `pg_cron` & Observability)
```bash
# Start PostgreSQL 16 with pg_cron, pgcrypto, uuid-ossp
docker compose -f docker/docker-compose.yml up -d

# Start PostgreSQL 16 + isolated local MockAPI_Server (M0-T3)
docker compose -f docker/docker-compose.yml --profile mock up -d

# Start Option A Self-Hosted Observability Stack (Prometheus 127.0.0.1:9090, Alertmanager 127.0.0.1:9093, Loki 127.0.0.1:3100, Grafana OSS 127.0.0.1:3001)
docker compose -f docker/docker-compose.yml --profile observability up -d
```

<details>
<summary><strong>M1 Infrastructure & Security Audit Commands</strong></summary>

```bash
# Zero-Public-Port Ingress audit (dry-run mode for CI)
bash infra/verification/verify-zero-ports.sh --dry-run

# Ingress Anycast (<140ms) & Meta Graph Peering (<15ms) probe
bash infra/verification/probe-latency.sh --dry-run

# PostgreSQL 16 10s pg_cron & advisory lock fallback verification
psql -U chronosend -d chronosend_db -f infra/verification/test-pg-cron-10s.sql
```

</details>

---

## Reference Documentation

| Document | Purpose |
| :--- | :--- |
| [PROJECT.md](./PROJECT.md) | Program Milestones (`M0`–`M7`) and Epic-to-Issue mapping (`#1`–`#41`) |
| [Repository.md](./Repository.md) | Detailed Repository Architecture, Invariants, Guardrails & Command Reference |
| [docs/adr/002-dual-profile-hosting.md](./docs/adr/002-dual-profile-hosting.md) | Ratified ADR-002: Dual-Profile Zero-Trust Hosting (`M0-T6` / `#34`) |
| [docs/contracts/mock_reconciliation_v4_4.md](./docs/contracts/mock_reconciliation_v4_4.md) | Frozen M0-T3 Contract Reconciliation ADR (7 Errata + 8 MockAPI Deltas) |
| [docs/runbooks/SOP-01.md](./docs/runbooks/SOP-01.md) · [FINOPS-01.md](./docs/runbooks/FINOPS-01.md) | M4 Operational & FinOps Runbooks (`SOP-01`..`SOP-05`, `FINOPS-01`) |
| [SECURITY.md](./SECURITY.md) | Security Policy, KMS/Crypto-Shredding Controls & Vulnerability Reporting |
| [infra/README.md](./infra/README.md) | Milestone M1 IaC, Dual Hosting Profiles & Verification Guide |
| [infra/finops/cost_model_v4_4.md](./infra/finops/cost_model_v4_4.md) | Dual-Hosting Unit-Economics & FinOps Ledger |
| [tests/README.md](./tests/README.md) | Testing Strategy, Datasets, `k6` Soak Harnesses & Verification Suites |
| [docs/README.md](./docs/README.md) | Historical & Master Documentation Portal |
