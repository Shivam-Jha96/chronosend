import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { runAdapterContractSuite } from '@chronosend/adapter-test-kit';
import {
  buildDiscordScheduleSlashCommand,
  buildDiscordTimePickerComponents,
  DiscordAdapter,
  DiscordGatewaySession
} from '../src/index.js';

function createEd25519KeyPairHex() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const rawPubKeyHex = spkiDer.subarray(spkiDer.length - 32).toString('hex');
  return { rawPubKeyHex, privateKey };
}

function signDiscordBody(rawBody: string, timestamp: string, privateKey: crypto.KeyObject): string {
  return crypto.sign(null, Buffer.from(timestamp + rawBody, 'utf8'), privateKey).toString('hex');
}

const SNOWFLAKE_CHANNEL = '123456789012345678';
const SNOWFLAKE_THREAD = '223456789012345678';
const SNOWFLAKE_USER = '323456789012345678';
const SNOWFLAKE_DM_CHANNEL = '423456789012345678';

describe('DiscordAdapter (OMNI-04)', () => {
  it('passes runAdapterContractSuite offline with real Ed25519 webhook verification', async () => {
    const { rawPubKeyHex, privateKey } = createEd25519KeyPairHex();
    const adapter = new DiscordAdapter({ publicKeyHex: rawPubKeyHex });
    const payload = { type: 1 };
    const rawBody = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const sig = signDiscordBody(rawBody, timestamp, privateKey);

    await runAdapterContractSuite(adapter, {
      mockRecipient: SNOWFLAKE_CHANNEL,
      mockAccountConfig: {
        accountId: 'disc-acct-1',
        userId: 'user-1',
        channelId: 'discord',
        accountIdentifier: 'chronosend-bot',
        credentials: {
          botToken: 'test_discord_bot_token',
          publicKeyHex: rawPubKeyHex
        }
      },
      webhookSample: {
        payload,
        rawBody,
        headers: {
          'x-signature-ed25519': sig,
          'x-signature-timestamp': timestamp
        },
        invalidHeaders: {
          'x-signature-ed25519': 'a'.repeat(128),
          'x-signature-timestamp': timestamp
        },
        expectHandled: true
      }
    });
  });

  it('dispatches to channel, thread, and DM targets via REST v10', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, body });
      if (url.endsWith('/users/@me/channels')) {
        return new Response(JSON.stringify({ id: SNOWFLAKE_DM_CHANNEL }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: '999999999999999999' }), { status: 200 });
    });

    const adapter = new DiscordAdapter({ fetchFn });
    await adapter.initialize({
      accountId: 'disc-live-1',
      userId: 'user-1',
      channelId: 'discord',
      accountIdentifier: 'bot-1',
      credentials: { botToken: 'live_bot_token' }
    });

    const baseJob = {
      userId: 'user-1',
      channelAccountId: 'disc-live-1',
      channelId: 'discord',
      scheduledFor: new Date(),
      timezone: 'UTC',
      retryCount: 0
    };

    // Channel
    const chRes = await adapter.sendMessage({
      ...baseJob,
      id: 'j1',
      recipientId: `channel:${SNOWFLAKE_CHANNEL}`,
      idempotencyKey: 'k1',
      payload: { text: 'Hello channel' }
    });
    expect(chRes.status).toBe('SENT');
    expect(calls[0]!.url).toBe(`https://discord.com/api/v10/channels/${SNOWFLAKE_CHANNEL}/messages`);

    // Thread
    const thRes = await adapter.sendMessage({
      ...baseJob,
      id: 'j2',
      recipientId: `thread:${SNOWFLAKE_THREAD}`,
      idempotencyKey: 'k2',
      payload: { text: 'Hello thread' }
    });
    expect(thRes.status).toBe('SENT');
    expect(calls[1]!.url).toBe(`https://discord.com/api/v10/channels/${SNOWFLAKE_THREAD}/messages`);

    // DM (resolves DM channel first, then posts message)
    const dmRes = await adapter.sendMessage({
      ...baseJob,
      id: 'j3',
      recipientId: `dm:${SNOWFLAKE_USER}`,
      idempotencyKey: 'k3',
      payload: { text: 'Hello DM', metadata: { includeTimePicker: true } }
    });
    expect(dmRes.status).toBe('SENT');
    expect(calls[2]!.url).toBe('https://discord.com/api/v10/users/@me/channels');
    expect(calls[2]!.body.recipient_id).toBe(SNOWFLAKE_USER);
    expect(calls[3]!.url).toBe(`https://discord.com/api/v10/channels/${SNOWFLAKE_DM_CHANNEL}/messages`);
    expect(Array.isArray(calls[3]!.body.components)).toBe(true);
  });

  it('builds /schedule slash command and interactive time picker components', () => {
    const cmd = buildDiscordScheduleSlashCommand();
    expect(cmd.name).toBe('schedule');
    expect(cmd.type).toBe(1);
    const optNames = cmd.options.map((o) => o.name);
    expect(optNames).toEqual(['target', 'time', 'message', 'repeat']);

    const components = buildDiscordTimePickerComponents();
    expect(components).toHaveLength(1);
    expect(components[0]!.type).toBe(1);
    expect(components[0]!.components[0]!.type).toBe(3);
    expect(components[0]!.components[0]!.options.length).toBeGreaterThanOrEqual(4);
  });

  it('verifies Ed25519 PING and /schedule interactions and rejects tampered signatures', async () => {
    const { rawPubKeyHex, privateKey } = createEd25519KeyPairHex();
    const adapter = new DiscordAdapter({ publicKeyHex: rawPubKeyHex });
    const ts = '1734160000';

    const pingRaw = JSON.stringify({ type: 1 });
    const pingRes = await adapter.handleWebhook(
      { type: 1 },
      { 'x-signature-ed25519': signDiscordBody(pingRaw, ts, privateKey), 'x-signature-timestamp': ts },
      pingRaw
    );
    expect(pingRes.handled).toBe(true);
    expect(pingRes.actionTaken).toBe('PING_PONG');

    const slashPayload = { type: 2, data: { name: 'schedule' } };
    const slashRaw = JSON.stringify(slashPayload);
    const slashRes = await adapter.handleWebhook(
      slashPayload,
      { 'x-signature-ed25519': signDiscordBody(slashRaw, ts, privateKey), 'x-signature-timestamp': ts },
      slashRaw
    );
    expect(slashRes.handled).toBe(true);
    expect(slashRes.actionTaken).toBe('SLASH_COMMAND:/schedule');

    // Tampered body must be rejected
    const badRes = await adapter.handleWebhook(
      slashPayload,
      { 'x-signature-ed25519': signDiscordBody(slashRaw, ts, privateKey), 'x-signature-timestamp': ts },
      JSON.stringify({ type: 2, data: { name: 'evil' } })
    );
    expect(badRes.handled).toBe(false);
    expect(badRes.actionTaken).toBe('INVALID_SIGNATURE');
  });

  it('handles Gateway v10 HELLO -> IDENTIFY + HEARTBEAT cleanly', () => {
    const sent: Array<Record<string, unknown>> = [];
    let onMsg: ((ev: { data?: unknown }) => void) | undefined;

    const session = new DiscordGatewaySession('test_bot', 513, () => ({
      send: (d) => sent.push(JSON.parse(d) as Record<string, unknown>),
      close: () => undefined,
      addEventListener: (_type, listener) => {
        onMsg = listener;
      }
    }));

    session.connect();
    onMsg?.({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60000 } }) });
    session.sendHeartbeat();
    session.close();

    expect(sent.some((p) => p.op === 2)).toBe(true);
    expect(sent.some((p) => p.op === 1)).toBe(true);
  });
});
