# SchedulerBot — Model C v4.4 HYBRID Message Scheduler Platform

> **Architecture**: Model C v4.4 HYBRID (Pure PostgreSQL 16+ ACID State Machine + Meta WhatsApp Cloud API `v22.0` + `wa.me` P2P Deep Links)  
> **Monorepo**: Turborepo + npm workspaces + TypeScript `5.7.3`  
> **Status**: `M0` Complete *(except external Meta BM ops on `#34`)* | `M1` Complete | `M2` & `M3` Implemented & Verified (PR `#41` — Meta Cloud API `v22.0`, 5 Utility Templates, Step 0 Auth, `< 5s` Two-Tier Opt-Out, Anti-Abuse Quotas, Scoped Circuit Breaker, NLU Schedule Creation, Phase-1 In-Chat Router & 5-Stage Hybrid CAS Engine)

---

## Executive Summary

**SchedulerBot (Model C v4.4 HYBRID)** is a 100% official **Meta WhatsApp Business Cloud API `v22.0`** scheduling platform that combines zero-cost personal peer-to-peer delivery (`$0.00` via pre-generated `https://wa.me` deep links) with a pre-authorized, database-enforced consent-gated Bot Relay fallback (`scheduled_relay_v1`).

### Core Architectural Guarantees (Phase 1 MVP)
- **Zero Double-Sends (`0.000%` P0 SLO)**: Enforced via PostgreSQL 16+ atomic Compare-And-Swap (`personal_send_confirmed_at IS NULL`, optimistic `version`), 30-second worker leases, bounded 10-second `pg_cron` Lease Reaper, and Meta `biz_opaque_callback_data` (`idempotency_key`).
- **Pure PostgreSQL 16+ Runtime**: Zero Redis, zero BullMQ, zero `pg-boss`, and zero Redlock in Phase 1. All durable state, partial-index scheduling, and stateless multi-pod webhook/conversation buffers live in PostgreSQL 16+ (`pg`, `pg_cron >= 1.5`, `pgcrypto`, `uuid-ossp`).
- **Zero-Trust Privacy & Zero Name Hashes**: Single-use 256-bit DEKs wrapped by Cloud KMS KEK, versioned native `BYTEA` AES-256-GCM ciphertexts, full 64-hex `HMAC-SHA256(PHONE_PEPPER, E164)` phone blind indexes, zero low-entropy name hashes, Pino nested wildcard log redaction, and 4-Tier Data Retention (`<= 24h` payload crypto-shredding via `E'\\x00'::bytea` + `wa_me_link = ''`, `90d` metadata, `30d` logs, `2y` consent proof).
- **Hard Recipient Consent & `< 5s` Two-Tier Opt-Out**: Plain-text UTF-8 `<= 500` characters only (multimedia permanently retired in v4.4), SQL-gated `recipient_consents` and `recipient_global_opt_outs`, per-sender `UNSUBSCRIBE <Name>`, and mandatory bare `STOP`.

---

## Monorepo Layout

```text
scheduler/
├── package.json                       # Root Turborepo & npm workspaces scripts
├── turbo.json                         # Task pipeline (build, typecheck, test, clean)
├── .env.example                       # Model C v4.4 HYBRID environment template
├── .github/workflows/ci.yml           # CI: v1.2 guardrails, build, typecheck, tests
├── scripts/
│   ├── check-v12-guardrails.mjs       # EP12-G2 / M0-T4 forbidden v1.2 & M1 IaC zero-storage guard
│   └── setup_m1_kanban.py             # Milestone M1 Kanban automation script
├── tests/
│   ├── m0-hygiene.test.ts             # Vitest baseline verification suite
│   ├── suites/
│   │   ├── m1-iac-and-finops.spec.ts  # M1 IaC, Lean VPS, AWS Terraform, FinOps & verification suite (22 tests)
│   │   ├── m1-ddl-reaper-retention.spec.ts # M1 PG 16 DDL, 10s bounded pg_cron reaper & 4-tier retention
│   │   ├── m2-meta-auth-compliance.spec.ts # M2 webhook HMAC/replay, Step 0 auth, opt-out, quotas & breaker (11 tests)
│   │   ├── m3-nlu-routing-hybrid-engine.spec.ts # M3 5-stage hybrid lifecycle, N=10 CAS race & RAM zeroization (4 tests)
│   │   ├── fsm-and-cas-contracts.spec.ts
│   │   ├── mockapi-v4-4-contract.spec.ts
│   │   ├── nlu-calibration-and-dataset.spec.ts
│   │   ├── security-privacy-retention.spec.ts
│   │   └── temporal-dst-39-cases.spec.ts
│   ├── datasets/                      # Deterministic test vectors & golden dataset
│   ├── load-k6/                       # Grafana k6 webhook & opt-out soak scripts
│   └── observability/                 # Prometheus alert rules & promtool test fixtures
│
├── infra/
│   ├── README.md                      # Milestone M1 IaC, Dual Profiles & Verification Guide
│   ├── lean-vps/                      # Lean VPS Zero-Trust Ingress Profile ($11.95–$27.80/mo)
│   │   ├── cloudflared/               # Outbound QUIC tunnel (0 public WAN ports)
│   │   ├── tailscale/                 # Bastion-free admin via WireGuard 100.x.y.z + FIDO2
│   │   ├── hardening/                 # UFW default-deny & Linux sysctl hardening
│   │   ├── postgres/                  # PostgreSQL 16 + pg_cron >= 1.5 + local pgBackRest
│   │   └── logging/                   # Promtail + Loki (Tier-3 30-day / 720h retention)
│   ├── terraform-aws/                 # Enterprise AWS Terraform Profile ($180.00/mo)
│   │   ├── main.tf, variables.tf, outputs.tf
│   │   ├── vpc.tf, security_groups.tf # Multi-AZ VPC with isolated DB subnets
│   │   ├── kms.tf                     # Envelope CMK (alias/schedulerbot-dek) + key rotation
│   │   ├── rds_aurora.tf              # Aurora PG 16 with pg_cron parameter group
│   │   ├── alb.tf, waf.tf             # TLS 1.3 ALB + WAFv2 rate limiting on /webhooks/whatsapp
│   │   ├── ecs.tf, ssm.tf             # Private Fargate tasks + SSM Session Manager
│   │   └── cloudwatch.tf              # Tier-3 30-day log groups
│   ├── finops/                        # Cost Modeling & Drift Governance
│   │   ├── budget-alerts.tf           # AWS Budgets ($180 base, $481.20 100k tier @ 75%/90%)
│   │   ├── prometheus-finops.rules    # >25% fallback drift alert over 24h & KMS metrics
│   │   └── cost_model_v4_4.md         # Reconciled unit-economics ledger (72.5%–79.1% savings)
│   └── verification/                  # Security & Performance Verification Scripts
│       ├── verify-zero-ports.sh       # nmap -Pn -p- audit asserting 0 open public WAN ports
│       ├── probe-latency.sh           # Anycast (<140ms) & Meta Graph peering (<15ms)
│       └── test-pg-cron-10s.sql       # PostgreSQL 16 sub-minute 10s cron & advisory lock fallback
│
├── apps/
│   ├── api-gateway/                   # Fastify v5 webhook ingress (/webhooks/whatsapp, raw-body HMAC, auth, opt-out, NLU, router, /metrics)
│   ├── delivery-worker/               # 5-stage Hybrid Lifecycle & PostgreSQL CAS lease dispatch engine + RAM zeroization
│   └── web-dashboard/                 # [Phase 2 / M7 / EPIC-11] Quarantined dashboard shell
│
├── adapters/
│   ├── whatsapp-cloud-api/            # [Phase 1] Official Meta Cloud API v22.0 HTTP adapter + 5 reconciled en_US UTILITY templates
│   ├── viber/                         # [Phase 2 / M6 / EPIC-09] Quarantined
│   ├── discord/                       # [Phase 2 / M6 / EPIC-09] Quarantined
│   ├── slack/                         # [Phase 2+ Backlog] Quarantined
│   ├── telegram/                      # [Phase 2+ Backlog] Quarantined
│   └── webhook/                       # [Phase 2+ Backlog] Quarantined
│
├── packages/
│   ├── types/                         # Canonical 10-state FSM & plain-text contracts
│   ├── adapter-sdk/                   # IChannelAdapter port & capabilities
│   ├── adapter-registry/              # Dynamic IoC adapter registry
│   ├── adapter-test-kit/              # Adapter contract test suite
│   ├── database/                      # PostgreSQL 16+ pg pool, migrations, lease reaper & 6 ACID/CAS repositories
│   ├── crypto/                        # Cloud KMS envelope encryption, AppDekKeyRing, blind indexing & zeroizeBuffer
│   ├── temporal/                      # Timezone inference & Phase-2 recurrence math
│   ├── logger/                        # Pino structured logger & PII redactor
│   └── config/                        # Zod-validated v4.4 environment config
│
├── tools/
│   ├── create-adapter/                # Adapter scaffolding CLI (v4.4 plain-text defaults)
│   └── typescript-config/             # Shared tsconfig bases
│
├── docker/
│   ├── Dockerfile.postgres            # PostgreSQL 16 with pg_cron >= 1.5
│   ├── postgres/init/00-extensions.sql
│   └── docker-compose.yml             # Local PG 16 (+ optional --profile mock MockAPI_Server)
│
└── docs/
    ├── adr/
    │   └── 002-dual-profile-hosting.md # Ratified ADR-002: Dual-Profile Zero-Trust Hosting
    ├── contracts/
    │   └── mock_reconciliation_v4_4.md # Frozen M0-T3 ADR (7 Errata + 8 MockAPI deltas)
    └── README.md                      # Historical & Master Documentation Portal
```

> **Retired V1.2 Artifacts**: `adapters/whatsapp-baileys`, `apps/scheduler-feeder`, `packages/queue`, Prisma (`@prisma/client`), Redis/BullMQ, `pg-boss`, and Cloudflare R2 media pipelines have been permanently removed per `BRD-FRD-WAPP-SCHED-V2.0` Appendix A.1.

---

## Quickstart & Verification

### 1. Prerequisites
- **Node.js**: `>= 20.0.0` (Node 22 LTS recommended)
- **npm**: `>= 10.0.0`
- **Docker**: Optional, for local PostgreSQL 16 + `pg_cron` (and optional `mockapi-server`)

### 2. Install, Verify & Build
```bash
cp .env.example .env
npm install
npm run lint:v12-guard
npm run build
npm run typecheck
npm test
```

### 3. Milestone M1 Infrastructure & FinOps Verification
```bash
# Run M1 IaC & FinOps automated Vitest suite (22 tests)
npx vitest run tests/suites/m1-iac-and-finops.spec.ts

# Execute Zero-Public-Port Ingress audit (dry-run mode for CI)
bash infra/verification/verify-zero-ports.sh --dry-run

# Execute Ingress Anycast (<140ms) & Meta Graph Peering (<15ms) probe
bash infra/verification/probe-latency.sh --dry-run

# Run PostgreSQL 16 10s pg_cron & advisory lock fallback verification
psql -U scheduler -d scheduler_db -f infra/verification/test-pg-cron-10s.sql
```

### 4. Local Infrastructure (PostgreSQL 16 + `pg_cron`)
```bash
# Start PostgreSQL 16 with pg_cron, pgcrypto, uuid-ossp
docker compose -f docker/docker-compose.yml up -d

# Start PostgreSQL + isolated local MockAPI_Server (M0-T3)
docker compose -f docker/docker-compose.yml --profile mock up -d
```

---

## Reference Documentation
- [PROJECT.md](./PROJECT.md) — Program Milestones (`M0`–`M7`) and Epic-to-Issue mapping (`#1`–`#41`)
- [Repository.md](./Repository.md) — Detailed Repository Architecture, Invariants & Verification Reference
- [docs/adr/002-dual-profile-hosting.md](./docs/adr/002-dual-profile-hosting.md) — Ratified ADR-002: Dual-Profile Zero-Trust Hosting
- [infra/README.md](./infra/README.md) — Milestone M1 IaC, Dual Hosting Profiles & Verification Guide
- [infra/finops/cost_model_v4_4.md](./infra/finops/cost_model_v4_4.md) — Dual-Hosting Unit-Economics & FinOps Ledger
- [docs/contracts/mock_reconciliation_v4_4.md](./docs/contracts/mock_reconciliation_v4_4.md) — Frozen M0-T3 Errata & MockAPI Reconciliation ADR
- [tests/README.md](./tests/README.md) — Testing Strategy, Datasets & Verification Suites (100+ Vitest assertions)
- [docs/README.md](./docs/README.md) — Historical Documentation Portal
