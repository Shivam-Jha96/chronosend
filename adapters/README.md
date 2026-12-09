# Omnichannel Adapters

This directory contains pluggable channel adapters for **Chronosend Model C v4.4 HYBRID**.

Every integration operates as an **independent npm workspace package** and implements the universal `IChannelAdapter` contract defined in `@chronosend/adapter-sdk` (`packages/adapter-sdk`).

> **Phase 1 vs. Phase 2 Scope:** In Phase 1 (`M0`–`M4`), only `whatsapp-cloud-api` is active. Non-WhatsApp adapters are **quarantined** until Phase 2 (`M6` / `EPIC-09` and Phase 2+ backlog). The legacy `whatsapp-baileys` adapter was permanently purged in `M0` (`scripts/check-v12-guardrails.mjs`).

---

## 🚀 How to Add a New App Integration

To add a new messaging service or app integration (e.g., Signal, Line, Twilio SMS):

1. **Run the Scaffolding CLI**:
   ```bash
   npm run create:adapter -- --name <channel-slug> --display "Display Name"
   ```
   *Example*:
   ```bash
   npm run create:adapter -- --name line --display "LINE Messaging"
   ```

2. **Implement Required `IChannelAdapter` Contract Methods**:
   Navigate to `adapters/<channel-slug>/src/<channel-slug>.adapter.ts` and implement `IChannelAdapter` from `@chronosend/adapter-sdk`:
   - Declare `readonly channelId: string`, `readonly displayName: string`, and `readonly capabilities: ChannelCapabilities` (rate limits, `supportsMedia`, `maxPayloadLength`).
   - Implement `initialize(accountConfig)`.
   - Implement `shutdown(accountId)`.
   - Implement `checkHealth(accountId)`.
   - Implement `validateRecipient(accountId, recipientId)`.
   - Implement `sendMessage(job)`.
   - *(Optional)* Implement `handleWebhook(payload, headers)` for incoming status callbacks and interactive replies.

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

## 📦 Existing Channel Adapters

| Adapter Directory | Package Name | Channel ID | Protocol / Transport | Status |
| :--- | :--- | :--- | :--- | :--- |
| [`whatsapp-cloud-api`](./whatsapp-cloud-api) | `@chronosend/adapter-whatsapp-cloud-api` | `whatsapp-cloud-api` | Official Meta WhatsApp Business Cloud API `v22.0` + 5 reconciled `en_US` `UTILITY` templates (80 mps ceiling, `recommendedJitterMs: 0`, plain-text `<= 500` UTF-8 chars, `supportsMedia: []`) | **Phase 1 Active** |
| [`viber`](./viber) | `@chronosend/adapter-viber` | `viber` | Viber REST Bot API | **Phase 2 (`M6` / `EPIC-09`) — Quarantined** |
| [`discord`](./discord) | `@chronosend/adapter-discord` | `discord` | Discord Gateway WebSocket (`v10`) / Interactions | **Phase 2 (`M6` / `EPIC-09`) — Quarantined** |
| [`telegram`](./telegram) | `@chronosend/adapter-telegram` | `telegram` | Telegram Bot API | **Phase 2+ Backlog — Quarantined** |
| [`slack`](./slack) | `@chronosend/adapter-slack` | `slack` | Slack Web API / Events | **Phase 2+ Backlog — Quarantined** |
| [`webhook`](./webhook) | `@chronosend/adapter-webhook` | `webhook` | HTTP POST JSON | **Phase 2+ Backlog — Quarantined** |
