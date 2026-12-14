import { describe, expect, it, vi } from 'vitest';
import { runAdapterContractSuite } from '@chronosend/adapter-test-kit';
import {
  buildViberCarouselPayload,
  computeViberSignature,
  ViberAdapter
} from '../src/index.js';

const MOCK_TOKEN = 'test_viber_auth_token_123';
const MOCK_USER_ID = '0123456789abcdefgh==';

describe('ViberAdapter (OMNI-03)', () => {
  it('passes runAdapterContractSuite offline with HMAC webhook verification', async () => {
    const adapter = new ViberAdapter();
    const payload = {
      event: 'delivered',
      timestamp: Date.now(),
      message_token: 99887766,
      user_id: MOCK_USER_ID
    };
    const rawBody = JSON.stringify(payload);
    const sig = computeViberSignature(rawBody, MOCK_TOKEN);

    await runAdapterContractSuite(adapter, {
      mockRecipient: MOCK_USER_ID,
      mockAccountConfig: {
        accountId: 'viber-acct-1',
        userId: 'user-1',
        channelId: 'viber',
        accountIdentifier: 'chronosend-viber-bot',
        credentials: { authToken: MOCK_TOKEN, senderName: 'Chronosend' }
      },
      webhookSample: {
        payload,
        rawBody,
        headers: { 'x-viber-content-signature': sig },
        invalidHeaders: { 'x-viber-content-signature': '0'.repeat(64) },
        expectHandled: true
      }
    });
  });

  it('validates Viber user ID tokens cleanly', async () => {
    const adapter = new ViberAdapter();
    expect((await adapter.validateRecipient('a', MOCK_USER_ID)).isValid).toBe(true);
    expect((await adapter.validateRecipient('a', '')).isValid).toBe(false);
    expect((await adapter.validateRecipient('a', 'short')).isValid).toBe(false);
    expect((await adapter.validateRecipient('a', 'has spaces in id')).isValid).toBe(false);
  });

  it('sends text and rich_media carousel payloads to Viber REST API', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(
        JSON.stringify({ status: 0, status_message: 'ok', message_token: 424242 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const adapter = new ViberAdapter({ fetchFn });
    await adapter.initialize({
      accountId: 'viber-live-1',
      userId: 'user-1',
      channelId: 'viber',
      accountIdentifier: 'bot-1',
      credentials: { authToken: 'live_token_abc', senderName: 'Chronosend Bot' }
    });

    // 1. Plain text send
    const textReceipt = await adapter.sendMessage({
      id: 'job-1',
      userId: 'user-1',
      channelAccountId: 'viber-live-1',
      channelId: 'viber',
      recipientId: MOCK_USER_ID,
      payload: { text: 'Standup in 10 minutes' },
      scheduledFor: new Date(),
      timezone: 'UTC',
      idempotencyKey: 'idem-1',
      retryCount: 0
    });

    expect(textReceipt.status).toBe('SENT');
    expect(textReceipt.externalMessageId).toBe('424242');
    expect(calls[0]!.url).toBe('https://chatapi.viber.com/pa/send_message');
    const headers0 = calls[0]!.init?.headers as Record<string, string>;
    expect(headers0['X-Viber-Auth-Token']).toBe('live_token_abc');
    const body0 = JSON.parse(String(calls[0]!.init?.body));
    expect(body0.type).toBe('text');
    expect(body0.text).toBe('Standup in 10 minutes');

    // 2. Rich carousel send
    const carouselReceipt = await adapter.sendMessage({
      id: 'job-2',
      userId: 'user-1',
      channelAccountId: 'viber-live-1',
      channelId: 'viber',
      recipientId: MOCK_USER_ID,
      payload: {
        text: 'Daily digest',
        metadata: {
          carousel: [
            {
              title: 'Meeting Reminder',
              body: '10:00 AM UTC',
              actionUrl: 'https://example.com/meet',
              actionText: 'Join'
            }
          ]
        }
      },
      scheduledFor: new Date(),
      timezone: 'UTC',
      idempotencyKey: 'idem-2',
      retryCount: 0
    });

    expect(carouselReceipt.status).toBe('SENT');
    const body1 = JSON.parse(String(calls[1]!.init?.body));
    expect(body1.type).toBe('rich_media');
    expect(body1.rich_media.Buttons.length).toBe(2);
  });

  it('builds valid rich_media carousel payloads via helper', () => {
    const payload = buildViberCarouselPayload(MOCK_USER_ID, 'Chronosend', [
      { title: 'Card 1', body: 'Details', actionUrl: 'https://example.com', actionText: 'View' }
    ]);
    expect(payload.type).toBe('rich_media');
    expect(payload.receiver).toBe(MOCK_USER_ID);
    expect(payload.rich_media.Type).toBe('rich_media');
    expect(payload.rich_media.Buttons[0]?.Text).toContain('Card 1');
    expect(payload.rich_media.Buttons[1]?.ActionType).toBe('open-url');
  });

  it('verifies X-Viber-Content-Signature HMAC-SHA256 over rawBody and parses events', async () => {
    const adapter = new ViberAdapter({ authToken: MOCK_TOKEN });

    for (const evt of [
      { event: 'message', sender: { id: MOCK_USER_ID }, message: { type: 'text', text: 'hi' } },
      { event: 'delivered', message_token: 111, user_id: MOCK_USER_ID },
      { event: 'seen', message_token: 112, user_id: MOCK_USER_ID },
      { event: 'subscribed', user: { id: MOCK_USER_ID, name: 'Alice' } },
      { event: 'unsubscribed', user_id: MOCK_USER_ID }
    ]) {
      const rawBody = JSON.stringify(evt);
      const sig = computeViberSignature(rawBody, MOCK_TOKEN);
      const res = await adapter.handleWebhook(evt, { 'X-Viber-Content-Signature': sig }, rawBody);
      expect(res.handled).toBe(true);
    }

    // Tampered rawBody must be rejected
    const orig = { event: 'message', sender: { id: MOCK_USER_ID } };
    const sig = computeViberSignature(JSON.stringify(orig), MOCK_TOKEN);
    const tamperedRaw = JSON.stringify({ event: 'message', sender: { id: 'evil_user_id_999' } });
    const rejected = await adapter.handleWebhook(orig, { 'x-viber-content-signature': sig }, tamperedRaw);
    expect(rejected.handled).toBe(false);
    expect(rejected.actionTaken).toBe('INVALID_SIGNATURE');

    // Missing signature must be rejected
    const missing = await adapter.handleWebhook(orig, {}, JSON.stringify(orig));
    expect(missing.handled).toBe(false);
  });
});
