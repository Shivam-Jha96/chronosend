# Project: SchedulerBot — Model C v4.4 HYBRID

> **Authoritative Baseline**: `SchedulerBot Implementation Plan & Milestones v2.0` (`2026-11-24`), `BRD-FRD-WAPP-SCHED-V2.0`, `Model C v4.4 HYBRID Final Specification`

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
| **`M2`** | `S3`–`S4` (W7–W10) | Phase 1 MVP | `EPIC-01` (`#1` Identity Bootstrap), `EPIC-07` (`#6` Meta Cloud API `v22.0` + 5 Utility Templates + Breaker), `EPIC-15` (`#15` Consent Gate, `<5s` Opt-Out, Quotas) | **Implemented (PR `#41`)** |
| **`M3`** | `S5`–`S6` (W11–W14) | Phase 1 MVP | `EPIC-02` (`#12` NLU + Plain-Text Gate), `EPIC-03` (`#2` Phase-1 Keywords/Buttons), `EPIC-04` (`#3` 5-Stage Hybrid CAS Engine) | **Implemented (PR `#41`)** |
| **`M4`** | `S7`–`S8` (W15–W18) | Phase 1 GA | `EPIC-06` (`#5` Zero-Double-Send SLOs, 13 Metrics, 4 Alerts, 5 Runbooks, `k6`/Chaos, 5% Canary -> GA) | Planned |
| **`S9`** | `S9` (W19–W20) | Hypercare | 14-day production stability buffer + `M5` Recurrence Retention & Meta Privacy ADR sign-off | Planned |
| **`M5`** | `S10`–`S11` (W21–W24) | Phase 2 | `EPIC-05` (`#4` Wall-Clock Recurrence), `[EPIC-03-P2]` (Slash Grammar, linked to `#2`) | Planned |
| **`M6`** | `S12`–`S13` (W25–W28) | Phase 2 | `EPIC-08` (`#7` Hexagonal SDK), `EPIC-09` (`#8` Viber & Discord Adapters) | Planned |
| **`M7`** | `S14`–`S16` (W29–W34) | Phase 2 GA | `EPIC-10` (`#9` Signal/LINE/iMessage), `EPIC-11` (`#10` Next.js Web Dashboard & Stripe SaaS) | Planned |

> **Retired Epic**: `EPIC-12` (`#11` — Multi-Modal Media / Cloudflare R2) is permanently closed (`NOT_PLANNED`) and blocked by CI (`scripts/check-v12-guardrails.mjs`).

## Key Contracts & Verification
- [docs/adr/002-dual-profile-hosting.md](./docs/adr/002-dual-profile-hosting.md) — Ratified ADR-002 Dual-Profile Zero-Trust Hosting (`M0-T6` / `#34`)
- [infra/README.md](./infra/README.md) — Milestone M1 IaC Layout, Dual Profiles & Quickstart Verification
- [infra/finops/cost_model_v4_4.md](./infra/finops/cost_model_v4_4.md) — Reconciled Dual-Hosting Unit-Economics & FinOps Ledger
- [tests/suites/m1-iac-and-finops.spec.ts](./tests/suites/m1-iac-and-finops.spec.ts) — Executable Vitest IaC & FinOps Specification Suite (22/22 Tests)
- [tests/suites/m1-ddl-reaper-retention.spec.ts](./tests/suites/m1-ddl-reaper-retention.spec.ts) — PostgreSQL 16+ DDL, 10s Bounded Lease Reaper & 4-Tier Retention Suite
- [tests/suites/m2-meta-auth-compliance.spec.ts](./tests/suites/m2-meta-auth-compliance.spec.ts) — M2 Webhook HMAC/Replay, Step 0 Auth, Two-Tier Opt-Out, Anti-Abuse Quotas & Scoped Circuit Breaker Suite (11/11 Tests)
- [tests/suites/m3-nlu-routing-hybrid-engine.spec.ts](./tests/suites/m3-nlu-routing-hybrid-engine.spec.ts) — M3 5-Stage Hybrid Lifecycle, `N=10` Concurrent CAS Race & RAM Zeroization Suite (4/4 Tests)
- [adapters/whatsapp-cloud-api/tests/cloud-api.spec.ts](./adapters/whatsapp-cloud-api/tests/cloud-api.spec.ts) — Meta Cloud API `v22.0` Adapter & 5 `en_US` Utility Templates Suite (6/6 Tests)
- [packages/database/tests/repositories.spec.ts](./packages/database/tests/repositories.spec.ts) — PostgreSQL 16+ ACID/CAS Repository Suite (10/10 Tests)
- [docs/contracts/mock_reconciliation_v4_4.md](./docs/contracts/mock_reconciliation_v4_4.md) — Frozen 7 Appendix A.2 Errata & 8 MockAPI sub-deltas
- `.github/workflows/ci.yml` — Automated v1.2/IaC guardrails, build, typecheck, and Vitest verification (15 suites, 100 passed)
