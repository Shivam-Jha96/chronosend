import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { runAdapterContractSuite } from '@chronosend/adapter-test-kit';
import {
  IMessageAdapter,
  SAFE_IMESSAGE_APPLESCRIPT
} from '../src/index.js';

describe('IMessageAdapter (@chronosend/adapter-imessage)', () => {
  it('passes the shared adapter contract suite in offline mock mode', async () => {
    const adapter = new IMessageAdapter();
    await runAdapterContractSuite(adapter, {
      mockRecipient: '+14155550155',
      mockAccountConfig: {
        accountId: 'imsg-acc-1',
        userId: 'user-1',
        channelId: 'imessage',
        accountIdentifier: 'sender@icloud.com',
        credentials: {
          transportMode: 'bluebubbles',
          bridgeUrl: 'http://127.0.0.1:1234',
          password: 'test_bluebubbles_password'
        }
      }
    });
    expect(adapter.capabilities.requiresPersistentSession).toBe(true);
    expect(adapter.capabilities.maxPayloadLength).toBe(2000);
    await adapter.shutdown('imsg-acc-1');
  });

  it('validates both E.164 phone numbers and Apple ID emails', async () => {
    const adapter = new IMessageAdapter();
    await adapter.initialize({
      accountId: 'imsg-val',
      userId: 'user-1',
      channelId: 'imessage',
      accountIdentifier: 'sender@icloud.com',
      credentials: { password: 'mock_password' }
    });

    expect((await adapter.validateRecipient('imsg-val', '+14155550155')).isValid).toBe(true);
    expect((await adapter.validateRecipient('imsg-val', 'Alice@iCloud.com')).formattedId).toBe('alice@icloud.com');
    expect((await adapter.validateRecipient('imsg-val', 'not-a-handle')).isValid).toBe(false);
    expect((await adapter.validateRecipient('imsg-val', '4155550155')).isValid).toBe(false);
  });

  it('dispatches via BlueBubbles REST mode with chatGuid and tempGuid', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe(
        'http://mac-bridge.internal:1234/api/v1/message/text?password=live_bb_password'
      );
      expect(init?.method).toBe('POST');
      const body = JSON.parse(String(init?.body)) as {
        chatGuid: string;
        message: string;
        tempGuid: string;
      };
      expect(body).toEqual({
        chatGuid: 'iMessage;-;alice@icloud.com',
        message: 'Hello from Chronosend',
        tempGuid: 'idemp-bb-1'
      });
      return new Response(
        JSON.stringify({ data: { guid: 'bb-guid-123' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const adapter = new IMessageAdapter({ fetchFn: fetchMock });
    await adapter.initialize({
      accountId: 'imsg-bb-live',
      userId: 'user-1',
      channelId: 'imessage',
      accountIdentifier: 'sender@icloud.com',
      credentials: {
        transportMode: 'bluebubbles',
        bridgeUrl: 'http://mac-bridge.internal:1234',
        password: 'live_bb_password'
      }
    });

    const receipt = await adapter.sendMessage({
      id: 'job-bb-1',
      userId: 'user-1',
      channelAccountId: 'imsg-bb-live',
      channelId: 'imessage',
      recipientId: 'alice@icloud.com',
      payload: { text: 'Hello from Chronosend' },
      scheduledFor: new Date(),
      timezone: 'UTC',
      idempotencyKey: 'idemp-bb-1',
      retryCount: 0
    });

    expect(receipt.status).toBe('SENT');
    expect(receipt.externalMessageId).toBe('bb-guid-123');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('executes macOS osascript with argv separation preventing injection', async () => {
    const execFileMock = vi.fn(async (_file: string, _args: readonly string[]) => ({
      stdout: '',
      stderr: ''
    }));

    const adapter = new IMessageAdapter({ execFileFn: execFileMock });
    await adapter.initialize({
      accountId: 'imsg-osa-live',
      userId: 'user-1',
      channelId: 'imessage',
      accountIdentifier: 'sender@icloud.com',
      credentials: {
        transportMode: 'applescript',
        password: 'live_local_password'
      }
    });

    const maliciousPayload = 'Hi" & do shell script "whoami" & "';
    const receipt = await adapter.sendMessage({
      id: 'job-osa-1',
      userId: 'user-1',
      channelAccountId: 'imsg-osa-live',
      channelId: 'imessage',
      recipientId: '+14155550155',
      payload: { text: maliciousPayload },
      scheduledFor: new Date(),
      timezone: 'UTC',
      idempotencyKey: 'idemp-osa-1',
      retryCount: 0
    });

    expect(receipt.status).toBe('SENT');
    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [cmd, args] = execFileMock.mock.calls[0]!;
    expect(cmd).toBe('osascript');
    expect(args).toEqual(['-e', SAFE_IMESSAGE_APPLESCRIPT, '+14155550155', maliciousPayload]);
    // Script itself must never contain user-supplied data
    expect(args[1]).toContain('item 1 of argv');
    expect(args[1]).toContain('item 2 of argv');
    expect(args[1]).not.toContain('whoami');
    expect(args[1]).not.toContain('+14155550155');
  });

  it('verifies BlueBubbles webhook via password or HMAC-SHA256 signature and rejects forged requests', async () => {
    const secret = 'bb_webhook_secret_456';
    const adapter = new IMessageAdapter();
    await adapter.initialize({
      accountId: 'imsg-wh',
      userId: 'user-1',
      channelId: 'imessage',
      accountIdentifier: 'sender@icloud.com',
      credentials: {
        transportMode: 'bluebubbles',
        bridgeUrl: 'http://127.0.0.1:1234',
        password: 'test_bb_password',
        webhookSecret: secret
      }
    });

    const payload = { type: 'new-message', data: { guid: 'm-1' } };
    const rawBody = JSON.stringify(payload);
    const validHmac = createHmac('sha256', secret).update(rawBody).digest('hex');

    const okPassword = await adapter.handleWebhook(payload, {
      'x-bluebubbles-password': secret
    }, rawBody);
    expect(okPassword.handled).toBe(true);
    expect(okPassword.actionTaken).toBe('BLUEBUBBLES_EVENT:new-message');

    const okHmac = await adapter.handleWebhook(payload, {
      'x-bluebubbles-signature': validHmac
    }, rawBody);
    expect(okHmac.handled).toBe(true);

    const bad = await adapter.handleWebhook(payload, {
      'x-bluebubbles-password': 'wrong_password'
    }, rawBody);
    expect(bad.handled).toBe(false);
    expect(bad.actionTaken).toBe('INVALID_SIGNATURE');
  });
});
