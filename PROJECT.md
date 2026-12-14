# Project: Chronosend — Model C v4.4 HYBRID

> **Authoritative Baseline**: `Chronosend Implementation Plan & Milestones v2.0` (`2026-11-24`), `BRD-FRD-WAPP-SCHED-V2.0`, `Model C v4.4 HYBRID Final Specification`

## Architecture (Phase 1 MVP)
- **Transport**: 100% official **Meta WhatsApp Business Cloud API `v22.0`** + zero-cost `https://wa.me` P2P deep links (Models C v4.4 HYBRID). Plain-text UTF-8 `<= 500` characters only.
- **State Machine & Queuing**: Pure **PostgreSQL 16+** (`pg` pool, 10-state `scheduled_message_status` FSM, optimistic CAS `version`, 30s worker leases, bounded 10s `pg_cron >= 1.5` Lease Reaper). Zero Redis, zero BullMQ, zero `pg-boss`, zero Prisma, zero Baileys in Phase 1.
- **Security & Privacy**: Single-use 256-bit DEKs wrapped via Cloud KMS KEK, versioned `BYTEA` AES-256-GCM ciphertexts, full 64-hex `HMAC-SHA256(PHONE_PEPPER, E164)` blind indexing, zero low-entropy name hashes, Pino nested wildcard PII redaction, and 4-Tier Retention (`<= 24h` shred `E'\\x00'::bytea` + `wa_me_link = ''`, `90d` metadata, `30d` logs, `2y` statutory consent proof).
- **Compliance**: Hard SQL-enforced `recipient_consents` gate, `< 5s` Two-Tier Opt-Out (`STOP` + `UNSUBSCRIBE <Name>`), 5 `en_US` `UTILITY` templates, WABA quality circuit breaker.

## Program Milestones (`M0`–`M7`)

| Milestone | Sprint Window | Phase | Scope & Mapped GitHub Issues | Status |
| :--- | :--- | :--- | :--- | :--- |
| **`M0`** | `S0` (W1–W2) | Phase 1 Prep | V1.2 purge (`M0-T2`), MockAPI reconciliation ADR & isolation (`M0-T3`, `#16`), CI/CD (`M0-T4`), Docs sync (`M0-T5`), GitHub governance (`M0-T1`), ADR-002 ratified & Meta BM kickoff (`M0-T6`, `#34`) | **Completed** *(external Meta BM ops on `#34`)* |
| **`M1`** | `S1`–`S2` (W3–W6) | Phase 1 MVP | `EPIC-14` (`#14` Zero-Trust Edge, `#20`–`#31`), `EPIC-13` (`#13` KMS/Crypto `#35`, Pino `#36`, 4-Tier Retention `#37`), `[EPIC-04-DDL]` (`#19`, `#38` PG 16+ 5+2 tables & 10-state FSM, `#39` `pg_cron` 10s reaper & lock `440010` fallback) | **Completed** |
| **`M2`** | `S3`–`S4` (W7–W10) | Phase 1 MVP | `EPIC-01` (`#1` Identity Bootstrap), `EPIC-07` (`#6` Meta Cloud API `v22.0` + 5 Utility Templates + Breaker), `EPIC-15` (`#15` Consent Gate, `<5s` Opt-Out, Quotas) | **Implemented & Hardened (PR `#41`, `#49`)** |
| **`M3`** | `S5`–`S6` (W11–W14) | Phase 1 MVP | `EPIC-02` (`#12` NLU + Plain-Text Gate), `EPIC-03` (`#2` Phase-1 Keywords/Buttons), `EPIC-04` (`#3` 5-Stage Hybrid CAS Engine) | **Implemented & Hardened (PR `#41`, `#49`)** |
| **`M4`** | `S7`–`S8` (W15–W18) | Phase 1 GA | `EPIC-06` (`#5` Option A Self-Hosted Observability Stack: Prometheus `v2.55.1`, Alertmanager `v0.27.0`, Loki `3.1.1`, Grafana OSS `11.3.1` with SLO & FinOps dashboards, 13 canonical `scheduler_*` SLO/FinOps metrics + `scheduler_recurrence_misfired_total` across `api-gateway` `:3000/metrics` & `delivery-worker` `:9101/metrics`, 4 canonical SLO alerts + FinOps drift rules, 6 runbooks `SOP-01`..`SOP-05` & `FINOPS-01`, `MANUAL_ACTIVITIES_PREETI.md`, `k6` soak scripts, `FR-REL-05` retry certification, CI observability gate) | **Implemented (PR `#61`, `#65`)** *(external `5%` Canary -> `100%` GA live WABA rollout pending on `#5`)* |
| **`S9`** | `S9` (W19–W20) | Hypercare | 14-day production stability buffer + `M5` Recurrence Retention & Meta Privacy ADR ([ADR-003](./docs/adr/003-m5-recurrence-retention-privacy.md)) | **ADR-003 Ratified (PR `#69`)** *(14-day prod Hypercare pending post-M4 GA)* |
| **`M5`** | `S10`–`S11` (W21–W24) | Phase 2 | `EPIC-05` (`#4` Wall-Clock Recurrence engine, `003_m5_wall_clock_recurrence.sql`, single-row CAS advance, `scheduler_recurrence_misfired_total`), `[EPIC-03-P2]` (`#48` Power-User Slash Grammar `/list`, `/schedule --repeat`, `/edit`, `/cancel`, `/timezone`, linked to `#2`) | **Implemented & Feature-Gated (PR `#65`, `#69`)** *(`ENABLE_PHASE2_SLASH_COMMANDS=false`, `ENABLE_PHASE2_RECURRENCE=false`)* |
| **`M6`** | `S12`–`S13` (W25–W28) | Phase 2 | `EPIC-08` (`#7` Hexagonal Transport SDK `IMessagingTransportAdapter` + `@chronosend/adapter-test-kit` + `create-adapter`), `EPIC-09` (`#8` Viber REST `HMAC-SHA256` & Discord Gateway `v10` `Ed25519` adapters, `004_m6_platform_sessions.sql`) | **Implemented (PR `#69`)** |
| **`M7`** | `S14`–`S16` (W29–W34) | Phase 2 GA | `EPIC-10` (`#9` Tier-2 bridges: Signal `signal-cli` JSON-RPC 2.0, LINE Messaging API `v2` Flex, iMessage BlueBubbles), `EPIC-11` (`#10` Universal Web Control Plane `apps/web-dashboard`, Portal API/JWT/Bulk CSV/SSE, Stripe SaaS billing, `005_m7_saas_billing_and_batches.sql`) | **Implemented (PR `#69`)** |

> **Retired Epic**: `EPIC-12` (`#11` — Multi-Modal Media / Cloudflare R2) is permanently closed (`NOT_PLANNED`) and blocked by CI (`scripts/check-v12-guardrails.mjs`).

## Key Contracts & Verification
- [docs/adr/002-dual-profile-hosting.md](./docs/adr/002-dual-profile-hosting.md) — Ratified ADR-002 Dual-Profile Zero-Trust Hosting (`M0-T6` / `#34`)
- [docs/adr/003-m5-recurrence-retention-privacy.md](./docs/adr/003-m5-recurrence-retention-privacy.md) — Ratified ADR-003 M5 Wall-Clock Recurrence Retention, Tier-1 Crypto-Shredding & Meta Privacy Invariants (`M5` / `#4`, PR `#69`)
- [infra/README.md](./infra/README.md) — Milestone M1 IaC Layout, Dual Profiles, M4 Observability Stack & Verification
- [infra/finops/cost_model_v4_4.md](./infra/finops/cost_model_v4_4.md) — Reconciled Dual-Hosting Unit-Economics & FinOps Ledger
- [tests/suites/m1-iac-and-finops.spec.ts](./tests/suites/m1-iac-and-finops.spec.ts) — Executable Vitest IaC & FinOps Specification Suite (22/22 Tests)
- [tests/suites/m1-ddl-reaper-retention.spec.ts](./tests/suites/m1-ddl-reaper-retention.spec.ts) — PostgreSQL 16+ DDL, 10s Bounded Lease Reaper & 4-Tier Retention Suite (7 Tests: 5 offline + 2 live PG16)
- [tests/suites/m2-meta-auth-compliance.spec.ts](./tests/suites/m2-meta-auth-compliance.spec.ts) — M2 Webhook HMAC/Replay, Step 0 Auth, Two-Tier Opt-Out, Anti-Abuse Quotas & Scoped Circuit Breaker Suite (11/11 Tests)
- [tests/suites/m3-nlu-routing-hybrid-engine.spec.ts](./tests/suites/m3-nlu-routing-hybrid-engine.spec.ts) — M3 5-Stage Hybrid Lifecycle, `N=10` Concurrent CAS Race & RAM Zeroization Suite (4/4 Tests)
- [tests/suites/m2-m3-audit-remediation.spec.ts](./tests/suites/m2-m3-audit-remediation.spec.ts) — M2/M3 Audit Remediation Suite (8/8 Tests, PR `#49`)
- [tests/suites/m4-observability.spec.ts](./tests/suites/m4-observability.spec.ts) — M4 Option A Observability Metrics, Alert Rules & Runbook Contracts Suite (4/4 Tests, PR `#61`)
- [tests/suites/m5-phase2-slash-grammar.spec.ts](./tests/suites/m5-phase2-slash-grammar.spec.ts) — M5 Phase-2 Power-User Slash Grammar (`FR-CLI-03..06` / `#48`) & M4 `FR-REL-05` Suite (11/11 Tests, PR `#65`)
- [tests/suites/m5-wall-clock-recurrence.spec.ts](./tests/suites/m5-wall-clock-recurrence.spec.ts) — M5 Wall-Clock Recurrence, Single-Row CAS Advance & ADR-003 Privacy Suite (12/12 Tests, PR `#69`)
- [tests/suites/m6-hexagonal-sdk-and-adapters.spec.ts](./tests/suites/m6-hexagonal-sdk-and-adapters.spec.ts) — M6 Hexagonal SDK, Zero-Coupling & Viber/Discord Webhook Verification Suite (6/6 Tests, PR `#69`)
- [tests/suites/m7-control-plane-billing.spec.ts](./tests/suites/m7-control-plane-billing.spec.ts) — M7 Portal JWT Auth, Bulk CSV, SSE Event Bus & Stripe Billing Webhook Suite (13/13 Tests, PR `#69`)
- [tests/suites/m7-web-dashboard.spec.ts](./tests/suites/m7-web-dashboard.spec.ts) — M7 Universal Web Control Plane Dashboard, CSP & Signal QR UI Suite (7/7 Tests, PR `#69`)
- [docs/runbooks/SOP-01.md](./docs/runbooks/SOP-01.md) · [SOP-02.md](./docs/runbooks/SOP-02.md) · [SOP-03.md](./docs/runbooks/SOP-03.md) · [SOP-04.md](./docs/runbooks/SOP-04.md) · [SOP-05.md](./docs/runbooks/SOP-05.md) · [FINOPS-01.md](./docs/runbooks/FINOPS-01.md) · [MANUAL_ACTIVITIES_PREETI.md](./docs/runbooks/MANUAL_ACTIVITIES_PREETI.md) — Operational, FinOps & Manual Ops Runbooks
- [adapters/whatsapp-cloud-api/tests/cloud-api.spec.ts](./adapters/whatsapp-cloud-api/tests/cloud-api.spec.ts) · [viber.spec.ts](./adapters/viber/tests/viber.spec.ts) · [discord.spec.ts](./adapters/discord/tests/discord.spec.ts) · [signal.spec.ts](./adapters/signal/tests/signal.spec.ts) · [line.spec.ts](./adapters/line/tests/line.spec.ts) · [imessage.spec.ts](./adapters/imessage/tests/imessage.spec.ts) — Phase-1 & Phase-2 Channel Adapter Contract Suites (30/30 Tests across 6 adapters)
- [packages/database/tests/repositories.spec.ts](./packages/database/tests/repositories.spec.ts) — PostgreSQL 16+ ACID/CAS Repository Suite (10/10 Tests)
- [docs/contracts/mock_reconciliation_v4_4.md](./docs/contracts/mock_reconciliation_v4_4.md) — Frozen 7 Appendix A.2 Errata & 8 MockAPI sub-deltas
- `.github/workflows/ci.yml` — Automated v1.2/IaC guardrails (`24 package.json, 118 code/SQL, & 30 infra files`), `npm audit --omit=dev --audit-level=high`, build, typecheck, and Vitest verification (**27 suites, 187 tests**: 185 unit/contract tests passing offline + 2 live PostgreSQL 16 + `pg_cron` DDL/benchmark tests passing in CI `verify-postgres-16`) + `verify-observability`
