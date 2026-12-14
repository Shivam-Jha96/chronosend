# Omnichannel Adapters

This directory contains pluggable channel adapters for the **Omnichannel Message Scheduler Platform**.

Every integration operates as an **independent npm workspace package** and implements the universal `IChannelAdapter` contract defined in `@chronosend/adapter-sdk`.

---

## 🚀 How to Add a New App Integration

To add a new messaging service or app integration (e.g., Signal, Viber, Line, WeChat, Twilio SMS, PagerDuty):

1. **Run the Scaffolding CLI**:
   ```bash
   npm run create:adapter -- --name <channel-slug> --display "Display Name"
   ```
   *Example*:
   ```bash
   npm run create:adapter -- --name viber --display "Viber Messenger"
   ```

2. **Implement Required Contract Methods**:
   Navigate to `adapters/<channel-slug>/src/<channel-slug>.adapter.ts`:
   - Declare static `capabilities` (rate limits, media support, formatting).
   - Implement `initialize(accountConfig)`.
   - Implement `validateRecipient(accountId, recipientId)`.
   - Implement `sendMessage(job)`.
   - (Optional) Implement `simulateActivity` for typing presence or `handleWebhook` for incoming status callbacks.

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

4. **Register with the Delivery Worker**:
   Export your adapter instance in `apps/delivery-worker/src/registry.ts`.

---

## 📦 Phase-1 & Phase-2 Channel Adapters

| Adapter Directory | Channel ID | Protocol / Transport | Phase / Type |
| :--- | :--- | :--- | :--- |
| `whatsapp-cloud-api` | `whatsapp-cloud-api` | Meta Graph REST API v22.0 | Phase-1 Official Business (WABA) |
| `viber` | `viber` | Viber REST Bot API (`HMAC-SHA256`) | Phase-2 Tier-1 Official Bot |
| `discord` | `discord` | Discord REST API & Gateway v10 (`Ed25519`) | Phase-2 Tier-1 Bot Client |
| `signal` | `signal` | `signal-cli` JSON-RPC 2.0 (Linked Device) | Phase-2 Tier-2 Privacy Bridge |
| `line` | `line` | LINE Messaging API v2 (`HMAC-SHA256`) | Phase-2 Tier-2 Regional Bot |
| `imessage` | `imessage` | BlueBubbles REST / macOS Bridge | Phase-2 Tier-2 Relay Bridge |
| `telegram` | `telegram` | Telegram Bot API | Additional Starter Bot |
| `slack` | `slack` | Slack Web API / Events | Additional Starter App |
| `webhook` | `webhook` | HTTP POST JSON | Generic Webhook / Zapier |
