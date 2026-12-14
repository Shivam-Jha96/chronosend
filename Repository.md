# `repo.md` — Chronosend (`Model C v4.4 HYBRID`)

> **Repository**: `chronosend-monorepo` (Turborepo `^2.11.14` + `npm@11.11.0` workspaces + TypeScript `^7.0.2` + Vitest `^5.1.2` + `@types/node ^26.6.12` + Node.js `>= 20.0.0`, 22 LTS recommended; `packages/logger` uses `pino ^10.4.0`, `packages/temporal` uses `luxon ^3.7.2`, `apps/api-gateway` uses `fastify ^5.12.9` + `@fastify/rate-limit ^11.3.0`)  
> **Authoritative Architecture**: **Model C v4.4 HYBRID** (`Chronosend Implementation Plan & Milestones v2.0`, `BRD-FRD-WAPP-SCHED-V2.0`, [docs/contracts/mock_reconciliation_v4_4.md](./docs/contracts/mock_reconciliation_v4_4.md), [docs/adr/003-m5-recurrence-retention-privacy.md](./docs/adr/003-m5-recurrence-retention-privacy.md))  
> **Current Program Phase**: `M0` Complete *(external Meta BM ops on `#34`)* | `M1` Complete (`EPIC-14` IaC, `EPIC-13` KMS/Pino/Retention, `EPIC-04-DDL` PG 16 Schema & `pg_cron` Reaper) | `M2` & `M3` Implemented & Hardened (PR `#41`, `#49`) | `M4` Implemented (PR `#61`, `#65`; *external 5% Canary -> 100% GA live WABA rollout pending on `#5`*) | `S9` ADR-003 Ratified | `M5`–`M7` Phase 2 Implemented & Feature-Gated (PR `#65`, `#69`)

---

## 1. What This Repository Is

**Chronosend (Model C v4.4 HYBRID)** is a **Meta WhatsApp Business Cloud API `v22.0`** message scheduling platform (with a Phase 2 omnichannel roadmap) that combines:
1. **Zero-Cost Personal P2P Delivery (`$0.00`)**: Pre-generated `https://wa.me/{E164}?text={Encoded}` deep links surfaced in interactive WhatsApp dispatch cards so the sender taps to send from their personal WhatsApp.
2. **Pre-Authorized Bot Relay Fallback (`scheduled_relay_v1`)**: Database-enforced, recipient-consent-gated official Meta Cloud API `v22.0` relay when the sender requests Bot Relay or does not confirm personal send within the escalation window.

---

## 2. Core Architectural Invariants (Phase 1 MVP)

All Phase 1 code, SQL, and tests **must** preserve these invariants:

- **Pure PostgreSQL 16+ Runtime (Zero Redis / Zero External Brokers)**:
  - Uses `pg` connection pooling, `pg_cron >= 1.5`, `pgcrypto`, and `uuid-ossp`.
  - **Zero** Redis, BullMQ, `pg-boss`, Redlock, or Prisma in Phase 1.
- **Zero Double-Sends (`0.000%` P0 SLO)**:
  - Enforced via PostgreSQL 16+ atomic Compare-And-Swap (`personal_send_confirmed_at IS NULL`, optimistic `version`), 30-second worker leases, bounded 10-second `pg_cron` Lease Reaper (Erratum A.2 #7), and Meta `biz_opaque_callback_data` (`idempotency_key`).
- **10-State Finite State Machine (`ScheduledMessageStatus`, Erratum A.2 #3)**:
  - Canonical states: `PENDING`, `NOTIFIED`, `FAST_TRACK`, `AWAITING_CONFIRMATION`, `DISPATCHING`, `SENT_VIA_PERSONAL`, `SENT_VIA_BOT`, `FAILED`, `CANCELLED`, `EXPIRED`.
  - Dispatch modes: `HYBRID | PERSONAL_ONLY | BOT_ONLY`.
- **Plain-Text Only (`<= 500` UTF-8 Characters)**:
  - `MAX_PLAINTEXT_MESSAGE_LENGTH = 500` (`BR-02`). Multimedia pipelines (Cloudflare R2, `@aws-sdk/client-s3`, `EPIC-12`) are **permanently retired**.
- **Zero-Trust Privacy & 4-Tier Retention (Errata A.2 #1, #2, #4)**:
  - Single-use 256-bit DEKs wrapped by Cloud KMS KEK (`KMS_KEY_ID=alias/chronosend-dek`), versioned `BYTEA` AES-256-GCM ciphertexts (`IV` 12 bytes + authTag).
  - Full 64-hex `HMAC-SHA256(PHONE_PEPPER, E164)` blind indexes for phone lookups. **Zero** low-entropy name hash columns (`sender_name_hash`, `recipient_name_hash` are banned by CI).
  - Pino/structured logger PII redaction on sensitive keys (`password`, `secret`, `token`, `text`, `payload`, `auth`, `credentials`).
  - **4-Tier Retention**: Tier 1 `<= 24h` payload crypto-shred (`E'\\x00'::bytea` + `wa_me_link = ''`), Tier 2 `90d` metadata purge, Tier 3 `30d` logs, Tier 4 `2y` statutory consent proof.
- **Hard Recipient Consent & `< 5s` Two-Tier Opt-Out**:
  - SQL-gated `recipient_consents` and `recipient_global_opt_outs`.
  - Supports per-sender `UNSUBSCRIBE <Name>` and mandatory bare `STOP`, tracked via `scheduler_opt_out_total{tier="GLOBAL|PER_SENDER"}` (Erratum A.2 #5).
- **Official Transport Only**:
  - Phase 1 registers **only** `whatsapp-cloud-api` (`@chronosend/adapter-whatsapp-cloud-api`, 80 mps / 4,800 rpm ceiling, `recommendedJitterMs: 0`).
  - `@whiskeysockets/baileys` and anti-ban typing/jitter heuristics are permanently retired.

---

## 3. Monorepo Layout

```text
chronosend/
├── package.json                         # Root Turborepo & npm workspaces scripts
├── turbo.json                           # Pipeline: build (^build), typecheck (^build), test (build), dev, clean
├── tsconfig.base.json                   # Strict ES2022 / NodeNext composite TypeScript base
├── .env.example                         # Model C v4.4 HYBRID environment template
├── .github/
│   ├── workflows/ci.yml                 # CI on master: verify (npm audit, guardrails, build, typecheck, tests), verify-postgres-16, verify-observability
│   ├── workflows/codeql.yml             # CodeQL SAST (javascript-typescript, security-extended)
│   └── dependabot.yml                   # Grouped weekly npm & GitHub Actions dependency updates
│
├── infra/                               # Milestone M1 Infrastructure-as-Code (EPIC-14)
│   ├── README.md                        # IaC Architecture & Verification Guide
│   ├── lean-vps/                        # Lean VPS Zero-Trust Ingress Profile ($11.95–$27.80/mo)
│   │   ├── cloudflared/                 # Outbound QUIC tunnel (0 public WAN ports)
│   │   ├── tailscale/                   # Bastion-free admin via WireGuard 100.x.y.z + FIDO2
│   │   ├── hardening/                   # UFW default-deny & Linux sysctl hardening
│   │   ├── postgres/                    # PostgreSQL 16 + pg_cron >= 1.5 + local pgBackRest
│   │   ├── logging/                     # Promtail + Loki (Tier-3 30-day / 720h retention)
│   │   └── observability/               # Prometheus v2.55.1, Alertmanager v0.27.0, Grafana OSS 11.3.1 provisioning & SLO/FinOps JSON dashboards, docker-compose.observability.yml
│   ├── terraform-aws/                   # Enterprise AWS Terraform Profile ($180.00/mo)
│   │   ├── main.tf, variables.tf, outputs.tf
│   │   ├── vpc.tf, security_groups.tf   # Multi-AZ VPC with isolated DB subnets
│   │   ├── kms.tf                       # Envelope CMK (alias/chronosend-dek) + key rotation
│   │   ├── rds_aurora.tf                # Aurora PG 16 with pg_cron parameter group
│   │   ├── alb.tf, waf.tf               # TLS 1.3 ALB + WAFv2 rate limiting on /webhooks/whatsapp
│   │   ├── ecs.tf, ssm.tf               # Private Fargate tasks + SSM Session Manager
│   │   └── cloudwatch.tf                # Tier-3 30-day log groups
│   ├── finops/                          # Cost Modeling & Drift Governance
│   │   ├── budget-alerts.tf             # AWS Budgets ($180 base, $481.20 100k tier @ 75%/90%)
│   │   ├── prometheus-finops.rules      # >25% fallback drift alert over 24h & KMS metrics
│   │   └── cost_model_v4_4.md           # Reconciled unit-economics ledger (72.5%–79.1% savings)
│   └── verification/                    # Security & Performance Verification Scripts
│       ├── verify-zero-ports.sh         # nmap -Pn -p- audit asserting 0 open public WAN ports
│       ├── probe-latency.sh             # Anycast (<140ms) & Meta Graph peering (<15ms)
│       └── test-pg-cron-10s.sql         # PostgreSQL 16 sub-minute 10s cron & advisory lock fallback
│
├── apps/
│   ├── api-gateway/                     # @chronosend/api-gateway — Fastify v5 ingress (@fastify/rate-limit, raw-body HMAC, auth, opt-out, anti-abuse, NLU, slash grammar, /api/webhooks/:channelId, M7 Portal API/JWT/CSV/SSE, Stripe webhooks, /metrics)
│   ├── delivery-worker/                 # @chronosend/delivery-worker — 5-stage Hybrid Lifecycle, CAS lease & M5 single-row recurrence advance + RAM zeroization + LeaseReaperFallbackLoop + :9101/metrics
│   └── web-dashboard/                   # @chronosend/web-dashboard — [M7 / EPIC-11] Universal Web Control Plane (calendar, Signal QR, bulk CSV SSE, SaaS billing, strict CSP)
│
├── adapters/
│   ├── whatsapp-cloud-api/              # [Phase 1 Active] Official Meta Cloud API v22.0 HTTP adapter + 5 reconciled en_US UTILITY templates
│   ├── viber/                           # [M6 / EPIC-09] Phase-2 Tier-1 Viber REST Bot API (HMAC-SHA256)
│   ├── discord/                         # [M6 / EPIC-09] Phase-2 Tier-1 Discord REST & Gateway v10 (Ed25519)
│   ├── signal/                          # [M7 / EPIC-10] Phase-2 Tier-2 signal-cli JSON-RPC 2.0 (Linked Device QR)
│   ├── line/                            # [M7 / EPIC-10] Phase-2 Tier-2 LINE Messaging API v2 (HMAC-SHA256, Flex cards)
│   ├── imessage/                        # [M7 / EPIC-10] Phase-2 Tier-2 BlueBubbles REST / macOS Bridge (HMAC-SHA256)
│   ├── slack/                           # [Phase 2+ Backlog] Starter adapter scaffold
│   ├── telegram/                        # [Phase 2+ Backlog] Starter adapter scaffold
│   └── webhook/                         # [Phase 2+ Backlog] Starter adapter scaffold
│
├── packages/
│   ├── types/                           # @chronosend/types — Canonical 10-state FSM, ChannelType, job/receipt contracts
│   ├── adapter-sdk/                     # @chronosend/adapter-sdk — IChannelAdapter / IMessagingTransportAdapter port & ChannelCapabilities
│   ├── adapter-registry/                # @chronosend/adapter-registry — Singleton IoC AdapterRegistry
│   ├── adapter-test-kit/                # @chronosend/adapter-test-kit — Reusable adapter contract test suite
│   ├── database/                        # @chronosend/database — PostgreSQL 16+ pg Pool, migrations (001/002/002b/003/004/005), LeaseReaper, recurrence-advance & 8 ACID/CAS repositories
│   ├── crypto/                          # @chronosend/crypto — KMS single-use DEK envelope, AppDekKeyRing, 64-hex blind index & zeroizeBuffer
│   ├── temporal/                        # @chronosend/temporal — TemporalEngine (IANA timezone & Luxon M5 wall-clock recurrence math)
│   ├── logger/                          # @chronosend/logger — Pino structured JSON Logger with nested wildcard PII redaction
│   └── config/                          # @chronosend/config — Zod-validated AppConfig (envSchema, loadConfig, Phase-2 flags & JWT/Stripe secrets)
│
├── tools/
│   ├── create-adapter/                  # CLI scaffolder for new @chronosend/adapter-* workspaces (v4.4 plain-text defaults)
│   └── typescript-config/               # @chronosend/typescript-config — Shared base.json & node.json tsconfigs
│
├── docker/
│   ├── Dockerfile.postgres              # postgres:16-bookworm + postgresql-16-cron
│   ├── Dockerfile.base                  # Base image definition
│   ├── postgres/init/00-extensions.sql  # Enables uuid-ossp, pgcrypto, pg_cron
│   └── docker-compose.yml               # Local PG 16 + optional `--profile mock` MockAPI_Server (:8080) + `--profile observability` Option A stack (:9090, :9093, :3100, :3001)
│
├── scripts/
│   ├── check-v12-guardrails.mjs         # M0-T4 / EP12-G2 CI guardrail scanner
│   └── ...                              # Doc builders (HTML/PDF) & GitHub Projects/Epics automation scripts
│
├── tests/
│   ├── m0-hygiene.test.ts               # M0 baseline guardrail unit tests
│   ├── docs/                            # TESTING_STRATEGY.md, FINAL_TEST_DESIGN.md
│   ├── datasets/                        # Canonical v4.4 JSON fixtures (MockAPI, NLU golden, 39 DST, FSM/chaos, security)
│   ├── suites/                          # Vitest specs (27 workspace suites / 187 tests total: M1–M7, Audit Remediation, Observability, FSM/CAS, MockAPI v4.4, NLU, security/retention, 39 DST cases)
│   ├── load-k6/                         # k6 soak & receipt-storm scripts
│   └── observability/                   # Prometheus alert rules (scheduler_alerts.yml) & promtool test fixtures
│
└── docs/
    ├── adr/002-dual-profile-hosting.md            # Ratified ADR-002: Dual-Profile Zero-Trust Hosting (M0-T6 / #34)
    ├── adr/003-m5-recurrence-retention-privacy.md # Ratified ADR-003: M5 Recurrence Retention & Meta Privacy (#4, PR #69)
    ├── contracts/mock_reconciliation_v4_4.md      # Frozen M0-T3 ADR (7 Errata + 8 MockAPI deltas)
    ├── runbooks/                                  # Operational, FinOps & Manual Ops SOPs (SOP-01.md..SOP-05.md, FINOPS-01.md, MANUAL_ACTIVITIES_PREETI.md)
    └── README.md                                  # Historical & Master Documentation Portal (note pre-v4.4 warning)
```

---

## 4. Commands & Verification

### Root Workspace Commands (`package.json`)
```bash
# 1. Install dependencies
npm install

# 2. Run M0-T4 / EP12-G2 forbidden v1.2 & SQL guardrail check
npm run lint:v12-guard

# 3. Build all Turborepo workspaces (required before Vitest imports dist/ outputs)
npm run build

# 4. Typecheck all workspaces
npm run typecheck

# 5. Run all Vitest unit/contract tests (root + workspace tests; 27 suites | 187 tests total: 185 offline + 2 live PG16 in CI)
npm test
# Or run root Vitest suites only:
npm run test:unit

# Targeted M4 observability & M5–M7 Phase-2 suites
npx vitest run tests/suites/m4-observability.spec.ts tests/suites/m5-phase2-slash-grammar.spec.ts tests/suites/m5-wall-clock-recurrence.spec.ts tests/suites/m6-hexagonal-sdk-and-adapters.spec.ts tests/suites/m7-control-plane-billing.spec.ts tests/suites/m7-web-dashboard.spec.ts

# 6. Scaffold a new channel adapter under adapters/<slug>
npm run create:adapter -- --name <channel-slug> --display "Display Name"

# 7. Clean build artifacts
npm run clean
```

### Local Docker Infrastructure
```bash
# Start PostgreSQL 16 with pg_cron, pgcrypto, uuid-ossp on localhost:5432
docker compose -f docker/docker-compose.yml up -d

# Start PostgreSQL 16 + isolated local MockAPI_Server on localhost:8080 (M0-T3)
docker compose -f docker/docker-compose.yml --profile mock up -d

# Start Option A Self-Hosted Observability Stack (Prometheus 127.0.0.1:9090, Alertmanager 127.0.0.1:9093, Loki 127.0.0.1:3100, Grafana OSS 127.0.0.1:3001)
docker compose -f docker/docker-compose.yml --profile observability up -d
```

### Optional Load & Observability Checks
```bash
# Validate Prometheus alert rules
promtool check rules tests/observability/scheduler_alerts.yml
promtool test rules tests/observability/scheduler_alerts.test.yml

# Run k6 load tests against local gateway / MockAPI_Server
k6 run -e BASE_URL=http://localhost:3000 -e META_APP_SECRET=dev-meta-app-secret tests/load-k6/webhook-ack-and-receipt-storm.js
k6 run -e MOCK_BASE_URL=http://localhost:8080 -e TEST_RUN_ID=soak-$(date +%s) tests/load-k6/optout-and-t0-slo-soak.js
```

---

## 5. CI/CD & Automated Guardrails

GitHub Actions (`.github/workflows/ci.yml`) runs 3 jobs on every push/PR to `master` using Node.js 22 LTS:
- `verify`: `npm ci` -> `npm audit --omit=dev --audit-level=high` -> `npm run lint:v12-guard` (`scripts/check-v12-guardrails.mjs`) -> `npm run build` -> `npm run typecheck` -> `npm test`
- `verify-postgres-16`: live PostgreSQL 16 + `pg_cron >= 1.5` container, `infra/verification/test-pg-cron-10s.sql`, and `tests/suites/m1-ddl-reaper-retention.spec.ts` (`EXPLAIN ANALYZE` + `<0.1ms` B-Tree benchmark)
- `verify-observability`: Compose profile validation, `promtool check config`/`test rules`, `amtool check-config`, Loki config check, and live Grafana datasource/dashboard API provisioning checks

Security & dependency automation:
- `.github/workflows/codeql.yml`: CodeQL SAST (`javascript-typescript`, `security-extended` queries) on push/PR/weekly schedule
- `.github/dependabot.yml`: grouped weekly `npm` and `github-actions` updates

### What `scripts/check-v12-guardrails.mjs` Enforces
Do **not** reintroduce any of the following—CI will fail immediately (`24 package.json, 118 code/SQL, & 30 infra files scanned`):
- **Banned npm dependencies**: `@whiskeysockets/baileys`, `bullmq`, `pg-boss`, `redlock`, `@aws-sdk/client-s3`, `@prisma/client`, `prisma`.
- **Banned retired directories**: `adapters/whatsapp-baileys`, `apps/scheduler-feeder`, `packages/queue`, `packages/database/prisma`.
- **Banned clean scripts**: POSIX-only `rm -rf` in `package.json` `clean` scripts (use Node `fs.rmSync` for Windows/cross-platform compatibility).
- **Banned code/SQL patterns** (outside `tests/`, `docs/`, `conversations/`):
  - `r2.cloudflarestorage.com`
  - `@whiskeysockets/baileys` or `@chronosend/adapter-whatsapp-baileys`
  - Invalid duplicated SQL cast `'\E'\\x00'::bytea'::bytea` (must be `E'\\x00'::bytea`)
  - Low-entropy name hash SQL columns `sender_name_hash` or `recipient_name_hash`
- **Milestone M1 IaC & FinOps Guardrails** (`infra/**`):
  - Zero `aws_s3_bucket` or `r2.cloudflarestorage.com` definitions in Phase 1 IaC ($0.00 media OpEx)
  - Zero Terraform security groups opening port 22 or 5432 to `0.0.0.0/0` (FR-NET-01, FR-NET-02)

---

## 6. Environment Configuration

Validated at runtime by `loadConfig()` in `packages/config/src/config.ts` (Zod schema). Key variables in `.env.example`:

| Group | Variables | Notes |
| :--- | :--- | :--- |
| **Runtime** | `NODE_ENV`, `LOG_LEVEL`, `PORT` (`3000`), `HOST` (`0.0.0.0`) | Standard Fastify/Logger settings |
| **Database** | `DATABASE_URL` | `postgresql://chronosend:chronosend_secret@localhost:5432/chronosend_db` |
| **KMS & Crypto** | `KMS_KEY_ID`, `KMS_ENDPOINT_URL`, `PHONE_PEPPER`, `APP_DEK_CIPHERTEXT`, `APP_DEK_MAP` | `PHONE_PEPPER` >= 32 chars (64-hex in prod); `KMS_ENDPOINT_URL` points to MockAPI in local/CI |
| **Meta Cloud API** | `META_GRAPH_API_BASE_URL`, `META_GRAPH_API_VERSION` (`v22.0`), `META_APP_SECRET`, `META_VERIFY_TOKEN`, `WABA_PHONE_NUMBER_ID`, `WABA_PHONE_E164`, `META_SYSTEM_USER_TOKEN` | Official Meta Graph API `v22.0` credentials |
| **Delivery Worker & Metrics** | `WORKER_POLL_INTERVAL_MS` (`2000`), `WORKER_METRICS_PORT` (`9101`), `WORKER_METRICS_HOST` (`0.0.0.0`) | Polling interval & Prometheus `/metrics` server for `apps/delivery-worker` |
| **Phase 2 Feature Gates & Billing** | `ENABLE_PHASE2_SLASH_COMMANDS` (`false`), `ENABLE_PHASE2_RECURRENCE` (`false`), `PHASE2_JWT_SECRET`, `STRIPE_WEBHOOK_SECRET` | Phase-2 slash grammar & recurrence flags (disabled by default until post-S9), Portal JWT signing secret & Stripe webhook HMAC secret |
| **Mock & Slash** | `MOCK_API_BASE_URL`, `ENABLE_PHASE2_SLASH_COMMANDS` | `MOCK_API_BASE_URL` overrides Graph API in CI; `ENABLE_PHASE2_SLASH_COMMANDS` defaults to `true` (`ADR-004` Zero-AI mode; `NLU_ENDPOINT_URL` permanently retired) |

---

## 7. Key Contracts & Frozen Decisions

### `IChannelAdapter` / `IMessagingTransportAdapter` (`packages/adapter-sdk`)
Every channel adapter implements:
- `channelId`, `displayName`, `capabilities` (`supportsMedia: []`, `maxPayloadLength: 500`, `rateLimit.recommendedJitterMs: 0` in Phase 1)
- `initialize(accountConfig)`, `shutdown(accountId)`, `checkHealth(accountId)`
- `validateRecipient(accountId, recipientId)`, `sendMessage(job)`, optional `handleWebhook(payload, headers, rawBody)`

### Frozen MockAPI & Errata Contract (`docs/contracts/mock_reconciliation_v4_4.md`)
- **5 `en_US` `UTILITY` templates** (updated from `en`):
  - `hybrid_dispatch_card_v1`: 2 body params + single trailing URL button `https://wa.me/{{1}}` + `✅ I Sent It` quick reply
  - `hybrid_notify_alice_v1`: 3 body params + `✏️ Edit Message` & `❌ Cancel Schedule` quick replies
  - `hybrid_escalation_v1`: 2 body params + single trailing URL button `https://wa.me/{{1}}` + `🤖 Send via Bot Now` & `✅ Already Sent` quick replies
  - `scheduled_cancelled_v1`: 2 body params (`{{1}}` Recipient, `{{2}}` scheduled time)
  - `scheduled_relay_v1`: Consent-gated Bot Relay fallback template
- **Message Recognition (`ADR-004` — Zero-AI In-Process)**: External `POST /v1/parse-schedule` (Delta `6.6`) is retired. All inbound messages are parsed deterministically in-process in English (`deterministic-message-parser.service.ts`) + default-on slash commands + 3-step Guided Wizard (`0` AI/LLM calls, enforced by CI).
- **KMS Mock (`/kms/*`)**: Canonical fields `plaintext`, `ciphertext_blob`, `key_id` (`alias/chronosend-dek`).
- **Test Isolation**: Concurrent CI / `k6` runs isolate state via `X-Test-Run-Id` header and `POST /mock/reset`.

---

## 8. Program Milestones (`M0`–`M7`)

- **`M0` (S0, W1–W2) — Phase 1 Prep (`Complete`, external Meta BM ops on `#34`)**: V1.2 purge, MockAPI reconciliation ADR, CI/CD guardrails, docs sync, ADR-002 ratified.
- **`M1` (S1–S2, W3–W6) — Phase 1 MVP (`Complete`)**: `EPIC-14` Zero-Trust Edge, `EPIC-13` KMS/Crypto/Pino/4-Tier Retention, `EPIC-04-DDL` PG 16+ schema + 10-state FSM + `pg_cron`.
- **`M2` (S3–S4, W7–W10) — Phase 1 MVP (`Implemented & Hardened — PR #41, #49`)**: `EPIC-01` Identity Bootstrap, `EPIC-07` Meta Cloud API `v22.0` + 5 Utility Templates + Circuit Breaker, `EPIC-15` Consent Gate, `<5s` Opt-Out & Quotas.
- **`M3` (S5–S6, W11–W14) — Phase 1 MVP (`Implemented & Hardened — PR #41, #49`)**: `EPIC-02` NLU + Plain-Text Gate, `EPIC-03` Phase-1 Keywords/Buttons, `EPIC-04` 5-Stage Hybrid CAS Engine.
- **`M4` (S7–S8, W15–W18) — Phase 1 GA (`Implemented — PR #61, #65`)**: `EPIC-06` Option A Self-Hosted Observability Stack (Prometheus `v2.55.1`, Alertmanager `v0.27.0`, Loki `3.1.1`, Grafana OSS `11.3.1` with SLO & FinOps dashboards), 13 canonical `scheduler_*` SLO/FinOps Prometheus metrics (+ `scheduler_recurrence_misfired_total` in M5) across `api-gateway` (`:3000/metrics`) and `delivery-worker` (`:9101/metrics`), 4 canonical SLO alerts + FinOps fallback drift rules, 6 runbooks (`docs/runbooks/SOP-01.md`..`SOP-05.md`, `FINOPS-01.md`) + `MANUAL_ACTIVITIES_PREETI.md`, `k6` soak scripts, `FR-REL-05` retry certification, and CI observability gate *(external `5%` Canary -> `100%` GA live WABA rollout pending on `#5`)*.
- **`S9` (W19–W20) — Hypercare (`ADR-003 Ratified — PR #69`)**: Ratified [docs/adr/003-m5-recurrence-retention-privacy.md](./docs/adr/003-m5-recurrence-retention-privacy.md); 14-day production stability window pending post-M4 GA.
- **`M5` (S10–S11, W21–W24) — Phase 2 (`Implemented & Feature-Gated — PR #65, #69`)**: `EPIC-05` (`#4` Wall-Clock Recurrence engine, `003_m5_wall_clock_recurrence.sql`, single-row CAS advance, `scheduler_recurrence_misfired_total`) & `[EPIC-03-P2]` (`#48` Power-User Slash Grammar `/list`, `/schedule --repeat`, `/edit`, `/cancel`, `/timezone`), gated behind `ENABLE_PHASE2_SLASH_COMMANDS=false` & `ENABLE_PHASE2_RECURRENCE=false`.
- **`M6` (S12–S13, W25–W28) — Phase 2 (`Implemented — PR #69`)**: `EPIC-08` (`#7` Hexagonal Transport SDK `IMessagingTransportAdapter` + `@chronosend/adapter-test-kit` + `create-adapter`) & `EPIC-09` (`#8` Viber REST `HMAC-SHA256` & Discord Gateway `v10` `Ed25519` adapters, `004_m6_platform_sessions.sql`).
- **`M7` (S14–S16, W29–W34) — Phase 2 GA (`Implemented — PR #69`)**: `EPIC-10` (`#9` Tier-2 bridges: Signal `signal-cli` JSON-RPC 2.0, LINE Messaging API `v2` Flex, iMessage BlueBubbles) & `EPIC-11` (`#10` Universal Web Control Plane `apps/web-dashboard`, Portal API/JWT/Bulk CSV/SSE, Stripe SaaS billing, `005_m7_saas_billing_and_batches.sql`).
- **Retired**: `EPIC-12` (Multi-Modal Media / Cloudflare R2) is permanently `NOT_PLANNED`.
