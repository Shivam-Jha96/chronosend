# Omnichannel Adapters

This directory contains pluggable channel adapters for **Chronosend Model C v4.4 HYBRID**.

Every integration operates as an **independent npm workspace package** and implements the universal `IChannelAdapter` (`IMessagingTransportAdapter` alias) contract defined in `@chronosend/adapter-sdk` (`packages/adapter-sdk`).

> **Phase 1 vs. Phase 2 Scope:** In Phase 1 (`M0`–`M4`), only `whatsapp-cloud-api` is active in production. Phase 2 Tier-1 (`viber`, `discord` — `M6` / `EPIC-09`) and Tier-2 (`signal`, `line`, `imessage` — `M7` / `EPIC-10`) adapters are implemented and verified via `@chronosend/adapter-test-kit` (PR `#69`), while starter scaffolds (`telegram`, `slack`, `webhook`) remain in the Phase 2+ backlog. Legacy unofficial socket adapters were permanently purged in `M0` (`scripts/check-v12-guardrails.mjs`).

---

## 🚀 How to Add a New App Integration

To add a new messaging service or app integration (e.g., Twilio SMS, Microsoft Teams):

1. **Run the Scaffolding CLI**:
   ```bash
   npm run create:adapter -- --name <channel-slug> --display "Display Name"
   ```
   *Example*:
   ```bash
   npm run create:adapter -- --name twilio-sms --display "Twilio SMS"
   ```

2. **Implement Required `IChannelAdapter` (`IMessagingTransportAdapter`) Contract Methods**:
   Navigate to `adapters/<channel-slug>/src/<channel-slug>.adapter.ts` and implement `IChannelAdapter` from `@chronosend/adapter-sdk`:
   - Declare `readonly channelId: string`, `readonly displayName: string`, and `readonly capabilities: ChannelCapabilities` (rate limits, `supportsMedia`, `maxPayloadLength`).
   - Implement `initialize(accountConfig)`.
   - Implement `shutdown(accountId)`.
   - Implement `checkHealth(accountId)`.
   - Implement `validateRecipient(accountId, recipientId)`.
   - Implement `sendMessage(job)`.
   - *(Optional)* Implement `handleWebhook(payload, headers, rawBody)` for incoming status callbacks, cryptographic signature verification (`HMAC-SHA256` / `Ed25519`), and interactive replies.

3. **Verify Compliance via the Contract Test Kit**:
   In your adapter test file, run:
   ```typescript
   import { runAdapterContractSuite } from '@chronosend/adapter-test-kit';
   import { MyAdapter } from '../src/index.js';

   await runAdapterContractSuite(new MyAdapter(), {
     mockRecipient: 'test-recipient',
     mockAccountConfig: { ... }
   });
   ```

4. **Register with `@chronosend/adapter-registry`**:
   Register your adapter instance with `AdapterRegistry` (`adapterRegistry.register(new MyAdapter())` from `@chronosend/adapter-registry`, defined in `packages/adapter-registry/src/registry.ts`).

---

## 📦 Phase-1 & Phase-2 Channel Adapters

| Adapter Directory | Package Name | Channel ID | Protocol / Transport | Phase / Status |
| :--- | :--- | :--- | :--- | :--- |
| [`whatsapp-cloud-api`](./whatsapp-cloud-api) | `@chronosend/adapter-whatsapp-cloud-api` | `whatsapp-cloud-api` | Official Meta WhatsApp Business Cloud API `v22.0` + 5 reconciled `en_US` `UTILITY` templates (80 mps ceiling, `recommendedJitterMs: 0`, plain-text `<= 500` UTF-8 chars, `supportsMedia: []`) | **Phase 1 Active (Official WABA)** |
| [`viber`](./viber) | `@chronosend/adapter-viber` | `viber` | Viber REST Bot API (`HMAC-SHA256` webhook verification, carousels & rich keyboards) | **Phase 2 Tier-1 (`M6` / `EPIC-09`, PR `#69`)** |
| [`discord`](./discord) | `@chronosend/adapter-discord` | `discord` | Discord REST API & Gateway `v10` (`Ed25519` interaction verification, `/schedule` slash command & deferred replies) | **Phase 2 Tier-1 (`M6` / `EPIC-09`, PR `#69`)** |
| [`signal`](./signal) | `@chronosend/adapter-signal` | `signal` | `signal-cli` JSON-RPC 2.0 (Linked Device QR pairing & E2EE bridge) | **Phase 2 Tier-2 (`M7` / `EPIC-10`, PR `#69`)** |
| [`line`](./line) | `@chronosend/adapter-line` | `line` | LINE Messaging API `v2` (`HMAC-SHA256` webhook verification & Flex Message cards) | **Phase 2 Tier-2 (`M7` / `EPIC-10`, PR `#69`)** |
| [`imessage`](./imessage) | `@chronosend/adapter-imessage` | `imessage` | BlueBubbles REST / macOS Relay Bridge (`HMAC-SHA256` signed callbacks) | **Phase 2 Tier-2 (`M7` / `EPIC-10`, PR `#69`)** |
| [`telegram`](./telegram) | `@chronosend/adapter-telegram` | `telegram` | Telegram Bot API | **Phase 2+ Starter Scaffold** |
| [`slack`](./slack) | `@chronosend/adapter-slack` | `slack` | Slack Web API / Events | **Phase 2+ Starter Scaffold** |
| [`webhook`](./webhook) | `@chronosend/adapter-webhook` | `webhook` | HTTP POST JSON (Generic Webhook / Zapier) | **Phase 2+ Starter Scaffold** |
