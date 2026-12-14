import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { runAdapterContractSuite } from '@chronosend/adapter-test-kit';
import {
  LineAdapter,
  buildLineFlexReminderCard
} from '../src/index.js';

const VALID_LINE_USER_ID = 'U0123456789abcdef0123456789abcdef';
const VALID_LINE_GROUP_ID = 'Cabcdef0123456789abcdef0123456789';

describe('LineAdapter (@chronosend/adapter-line)', () => {
  it('passes the shared adapter contract suite in offline mock mode', async () => {
    const adapter = new LineAdapter();
    await runAdapterContractSuite(adapter, {
      mockRecipient: VALID_LINE_USER_ID,
      mockAccountConfig: {
        accountId: 'line-acc-1',
        userId: 'user-1',
        channelId: 'line',
        accountIdentifier: 'Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        credentials: {
          channelAccessToken: 'test_line_access_token',
          channelSecret: 'test_line_secret'
        }
      }
    });
    expect(adapter.capabilities.supportsButtons).toBe(true);
    expect(adapter.capabilities.maxPayloadLength).toBe(5000);
    await adapter.shutdown('line-acc-1');
  });

  it('validates canonical 33-char LINE U/C/R IDs', async () => {
    const adapter = new LineAdapter();
    await adapter.initialize({
      accountId: 'line-val',
      userId: 'user-1',
      channelId: 'line',
      accountIdentifier: VALID_LINE_USER_ID,
      credentials: { channelAccessToken: 'mock_token' }
    });

    expect((await adapter.validateRecipient('line-val', VALID_LINE_USER_ID)).isValid).toBe(true);
    expect((await adapter.validateRecipient('line-val', VALID_LINE_GROUP_ID)).isValid).toBe(true);
    expect((await adapter.validateRecipient('line-val', 'U12345')).isValid).toBe(false);
    expect((await adapter.validateRecipient('line-val', 'X0123456789abcdef0123456789abcdef')).isValid).toBe(false);
  });

  it('dispatches Flex Message reminder cards with X-Line-Retry-Key header', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe('https://api.line.me/v2/bot/message/push');
      const headers = init?.headers as Record<string, string>;
      expect(headers['Authorization']).toBe('Bearer live_line_token');
      expect(headers['X-Line-Retry-Key']).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      );

      const body = JSON.parse(String(init?.body)) as {
        to: string;
        messages: Array<{ type: string; contents?: { type: string; footer?: unknown } }>;
      };
      expect(body.to).toBe(VALID_LINE_USER_ID);
      expect(body.messages).toHaveLength(1);
      expect(body.messages[0].type).toBe('flex');
      expect(body.messages[0].contents?.type).toBe('bubble');
      expect(body.messages[0].contents?.footer).toBeDefined();

      return new Response(
        JSON.stringify({ sentMessages: [{ id: 'line-msg-999' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const adapter = new LineAdapter({ fetchFn: fetchMock });
    await adapter.initialize({
      accountId: 'line-live',
      userId: 'user-1',
      channelId: 'line',
      accountIdentifier: VALID_LINE_USER_ID,
      credentials: {
        channelAccessToken: 'live_line_token',
        channelSecret: 'live_secret'
      }
    });

    const card = buildLineFlexReminderCard(
      'Standup Reminder',
      'Daily sync in 10 minutes',
      '2026-12-14 09:50 UTC',
      'https://app.chronosend.example/reminders/1'
    );
    expect(card.type).toBe('flex');
    expect(card.contents.type).toBe('bubble');

    const receipt = await adapter.sendMessage({
      id: 'job-line-flex-1',
      userId: 'user-1',
      channelAccountId: 'line-live',
      channelId: 'line',
      recipientId: VALID_LINE_USER_ID,
      payload: {
        text: 'Daily sync in 10 minutes',
        metadata: {
          flexCard: {
            title: 'Standup Reminder',
            body: 'Daily sync in 10 minutes',
            scheduledTimeLabel: '2026-12-14 09:50 UTC',
            actionUrl: 'https://app.chronosend.example/reminders/1'
          }
        }
      },
      scheduledFor: new Date('2026-12-14T09:50:00Z'),
      timezone: 'UTC',
      idempotencyKey: 'idemp-line-flex-1',
      retryCount: 0
    });

    expect(receipt.status).toBe('SENT');
    expect(receipt.externalMessageId).toBe('line-msg-999');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('verifies valid x-line-signature HMAC-SHA256 and rejects forged signatures', async () => {
    const secret = 'line_webhook_secret_123';
    const adapter = new LineAdapter();
    await adapter.initialize({
      accountId: 'line-wh',
      userId: 'user-1',
      channelId: 'line',
      accountIdentifier: VALID_LINE_USER_ID,
      credentials: {
        channelAccessToken: 'test_token',
        channelSecret: secret
      }
    });

    const payload = {
      events: [
        {
          type: 'message',
          source: { type: 'user', userId: VALID_LINE_USER_ID },
          message: { id: 'm1', type: 'text', text: 'hello' }
        }
      ]
    };
    const rawBody = JSON.stringify(payload);
    const validSig = createHmac('sha256', secret).update(rawBody).digest('base64');

    const okResult = await adapter.handleWebhook(payload, {
      'x-line-signature': validSig
    }, rawBody);
    expect(okResult.handled).toBe(true);
    expect(okResult.actionTaken).toBe('INBOUND_MESSAGE:1');

    const postbackPayload = {
      events: [{ type: 'postback', postback: { data: 'action=confirm' } }]
    };
    const postbackSig = createHmac('sha256', secret)
      .update(JSON.stringify(postbackPayload))
      .digest('base64');
    const pbResult = await adapter.handleWebhook(postbackPayload, {
      'X-Line-Signature': postbackSig
    });
    expect(pbResult.handled).toBe(true);
    expect(pbResult.actionTaken).toBe('POSTBACK:action=confirm');

    const badResult = await adapter.handleWebhook(payload, {
      'x-line-signature': 'Zm9yZ2VkX3NpZ25hdHVyZQ=='
    }, rawBody);
    expect(badResult.handled).toBe(false);
    expect(badResult.actionTaken).toBe('INVALID_SIGNATURE');
  });
});
