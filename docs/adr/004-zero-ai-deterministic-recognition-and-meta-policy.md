# ADR-004: Zero-AI Deterministic Message Recognition, Meta 2026 "AI Providers" Policy Compliance & Platform-Risk Contingency

> **Status:** Accepted & Enforced in CI  
> **Date:** 2026-12-15  
> **Authors:** `@Preeti123456`, `@Shivam-Jha96`  
> **Supersedes:** External `NLU_ENDPOINT_URL` (`POST /v1/parse-schedule`, MockAPI Delta 6.6)

---

## 1. Context & Policy Driver

Effective January 2026 and enforced globally throughout 2026 (including Meta's December 14, 2026 WhatsApp API cutoff of Instinct in India, the US, and most non-EU markets), Meta's **WhatsApp Business Solution Terms** prohibit *"AI Providers"* from using the WhatsApp Business API to distribute LLMs, generative AI platforms, or general-purpose AI assistants *"as determined by Meta in its sole discretion"*, and prohibit training or fine-tuning third-party AI models on WhatsApp user payloads.

Prior to this ADR, ChronoSend invoked an external HTTP NLU service (`NLU_ENDPOINT_URL` via `apps/api-gateway/src/services/nlu-client.service.ts`), creating three concrete risks ahead of Meta Business Manager verification (`#34`) and `UTILITY` template submission (`#46`):

1. **Missing Closed-Domain Gate:** Arbitrary open-domain messages fell through to `NLU_ENDPOINT_URL` and created bogus `AWAITING_RECIPIENT_E164` drafts.
2. **External AI / DPA Compliance Surface:** Maintaining any external LLM/NLU backend exposed ChronoSend to Meta's "sole discretion" AI Providers scrutiny and third-party zero-retention / no-training DPA obligations.
3. **Unnecessary Latency & Inference Cost:** External HTTP NLU parsing added network latency (`200–800 ms`), failure modes, and recurring inference cost for a narrow, structured scheduling domain.

---

## 2. Decision

**ChronoSend completely excludes NLU, LLMs, and generative AI from its runtime architecture (`0% AI / 100% Deterministic Logic`).**

### 2.1 Complete External NLU Removal & Zero-AI CI Guardrail
- Deleted `apps/api-gateway/src/services/nlu-client.service.ts` and removed `NLU_ENDPOINT_URL` from `@chronosend/config` and `.env.example`.
- Retired **MockAPI Delta 6.6 (`POST /v1/parse-schedule`)** in `docs/contracts/mock_reconciliation_v4_4.md`.
- Extended `scripts/check-v12-guardrails.mjs` with a mandatory **Zero-AI / Zero-NLU CI gate** that fails builds if `NLU_ENDPOINT_URL`, `parseScheduleInVolatileRam`, `/v1/parse-schedule`, `nlu-client.service.ts`, or AI/LLM SDK packages (`openai`, `@anthropic-ai/sdk`, `@google/generative-ai`, `@google/genai`, `langchain`, `@langchain/core`) ever enter production code or `package.json`.

### 2.2 English-Only Deterministic Message Recognition Engine
- Replaced external NLU with pure, linear-time, ReDoS-safe TypeScript modules:
  - `apps/api-gateway/src/services/deterministic-datetime-parser.ts` (timezone-aware wall-clock & relative English date/time parsing via `Intl.DateTimeFormat`)
  - `apps/api-gateway/src/services/deterministic-message-parser.service.ts` (priority-ordered rule engine: `HELP` → `OPT_OUT` → `CANCEL_SCHEDULE` → `SCHEDULE_RELAY` → closed-domain `UNKNOWN`)
- **Language Scope:** **English-only.** Non-English / Hinglish inputs and open-domain chatter cleanly reject to `UNKNOWN` with a concise utility guidance card and a 1-tap **`📅 New Schedule`** Guided Wizard button (`GUIDED_AWAITING_RECIPIENT` → `GUIDED_AWAITING_TIME` → `GUIDED_AWAITING_MESSAGE`) — never persisting bogus drafts.
- **Ambiguous Time Guard:** Ambiguous inputs (e.g., `"at 7"` without AM/PM, `"next Tuesday evening"`) route to a 1-tap `AWAITING_SCHEDULE_CONFIRM` confirmation card (`CONFIRM_DRAFT` / `DISCARD_DRAFT`).
- **Default-On Deterministic Slash Grammar:** `/schedule`, `/list`, `/edit`, `/cancel`, `/timezone`, and `/help` are enabled by default in Phase 1 (`ENABLE_PHASE2_SLASH_COMMANDS=true`), while wall-clock recurrence (`--repeat`) remains gated behind `ENABLE_PHASE2_RECURRENCE` (`ADR-003`).

### 2.3 Meta Business Manager (`#34`) & `UTILITY` Template (`#46`) Positioning
- ChronoSend MUST be positioned during Meta Business Manager onboarding, app review, and WABA display-name submission strictly as a:
  > **Deterministic B2C Scheduled Reminder & Operational Messaging Utility** (zero generative AI, zero LLMs, explicit double opt-in via `START`, `< 5s` two-tier opt-out via `STOP` / `UNSUBSCRIBE`, and user-initiated personal WhatsApp `wa.me` workflows).
- **Anti-Promotional Guard for `scheduled_relay_v1`:** Template submission notes and onboarding copy must emphasize user-requested personal/operational reminders (appointment reminders, follow-ups, time-sensitive coordination) — never marketing blasts or unsolicited promotions — to prevent `UTILITY -> MARKETING` reclassification that breaks FinOps (`FINOPS-01.md`).

### 2.4 "Rented Ground" Platform Concentration Contingency
Because Phase 1 relies on WhatsApp as its primary user ingress, ChronoSend maintains pre-built direct-relationship and multi-channel escape hatches already merged on `master` (M6 & M7):
- **Direct Web Control Plane:** `apps/web-dashboard` + Portal API/JWT/CSV/SSE (`apps/api-gateway/src/portal/`).
- **Non-WhatsApp Transport Adapters:** `adapters/signal`, `adapters/imessage`, `adapters/viber`, `adapters/discord`, `adapters/line`, plus `adapters/telegram` scaffold.
- **Contingency Activation Triggers:** If Meta delays WABA approval `> 14 business days`, reclassifies `scheduled_relay_v1` to `MARKETING` persistently, or imposes new consumer-utility API restrictions, immediately promote `apps/web-dashboard` + `adapters/telegram` / `adapters/signal` to primary user acquisition channels.

---

## 3. Consequences
- **Positive:** `0%` Meta AI Providers policy exposure, `0` third-party AI vendor DPAs, `$0.00/mo` inference cost, `< 5 ms` deterministic parse latency, `0` prompt-injection surface, and `>= 95%` Macro-F1 verified on all English golden dataset cases.
- **Trade-Off:** Free-form conversational or non-English (Hinglish) phrasing is intentionally not parsed; users receive immediate English syntax examples, `/schedule` slash commands, and the 1-tap 3-step Guided Wizard instead.
