import { describe, expect, it, vi } from 'vitest';
import { runAdapterContractSuite } from '@chronosend/adapter-test-kit';
import {
  SignalAdapter,
  validateSignalEndpoint,
  type JsonRpcRequest
} from '../src/index.js';

describe('SignalAdapter (@chronosend/adapter-signal)', () => {
  it('passes the shared adapter contract suite in offline mock mode', async () => {
    const adapter = new SignalAdapter();
    await runAdapterContractSuite(adapter, {
      mockRecipient: '+14155550101',
      mockAccountConfig: {
        accountId: 'sig-acc-1',
        userId: 'user-1',
        channelId: 'signal',
        accountIdentifier: '+14155550100',
        credentials: {
          rpcUrl: 'http://127.0.0.1:8080/api/v1/rpc',
          account: '+14155550100',
          authToken: 'test_signal_token'
        }
      }
    });
    expect(adapter.capabilities.requiresPersistentSession).toBe(true);
    expect(adapter.capabilities.maxPayloadLength).toBe(2000);
    await adapter.shutdown('sig-acc-1');
  });

  it('rejects arbitrary public SSRF endpoints (T-M7-04) and allows internal endpoints', async () => {
    expect(validateSignalEndpoint('http://127.0.0.1:8080/api/v1/rpc').valid).toBe(true);
    expect(validateSignalEndpoint('http://localhost:8080/api/v1/rpc').valid).toBe(true);
    expect(validateSignalEndpoint('http://signal-cli.internal:8080/api/v1/rpc').valid).toBe(true);
    expect(validateSignalEndpoint('http://100.64.12.34:8080/api/v1/rpc').valid).toBe(true);
    expect(validateSignalEndpoint('unix:/var/run/signal-cli/socket').valid).toBe(true);

    expect(validateSignalEndpoint('https://evil.example.com/rpc').valid).toBe(false);
    expect(validateSignalEndpoint('http://8.8.8.8:8080/rpc').valid).toBe(false);
    expect(validateSignalEndpoint('http://169.254.169.254/latest/meta-data').valid).toBe(false);

    const adapter = new SignalAdapter();
    await expect(
      adapter.initialize({
        accountId: 'sig-ssrf',
        userId: 'user-1',
        channelId: 'signal',
        accountIdentifier: '+14155550100',
        credentials: {
          rpcUrl: 'https://attacker.public.example/api/v1/rpc',
          account: '+14155550100'
        }
      })
    ).rejects.toThrow(/T-M7-04/);
  });

  it('executes secondary-device QR pairing flow (startLink -> finishLink)', async () => {
    const calls: JsonRpcRequest[] = [];
    const adapter = new SignalAdapter({
      rpcTransport: async (_endpoint, req) => {
        calls.push(req);
        if (req.method === 'startLink') {
          return {
            jsonrpc: '2.0',
            id: req.id,
            result: {
              deviceLinkUri: 'sgnl://linkdevice?uuid=abc123&pub_key=xyz789'
            }
          };
        }
        if (req.method === 'finishLink') {
          return {
            jsonrpc: '2.0',
            id: req.id,
            result: {
              number: '+14155550199'
            }
          };
        }
        return { jsonrpc: '2.0', id: req.id, result: {} };
      }
    });

    await adapter.initialize({
      accountId: 'sig-qr-live',
      userId: 'user-1',
      channelId: 'signal',
      accountIdentifier: '+14155550100',
      credentials: {
        rpcUrl: 'http://signal-cli.internal:8080/api/v1/rpc',
        account: '+14155550100',
        authToken: 'live_internal_token'
      }
    });

    const started = await adapter.startSecondaryDeviceQrPairing('sig-qr-live', 'Chronosend');
    expect(started.status).toBe('PENDING_PAIRING');
    expect(started.provisioningUri).toBe('sgnl://linkdevice?uuid=abc123&pub_key=xyz789');
    expect(started.qrPayload).toBe(started.provisioningUri);

    const finished = await adapter.finishSecondaryDeviceQrPairing('sig-qr-live', started.sessionId);
    expect(finished.status).toBe('ACTIVE');
    expect(finished.number).toBe('+14155550199');
    expect(calls.map((c) => c.method)).toEqual(['startLink', 'finishLink']);
  });

  it('supports deterministic offline QR pairing in test_ mode', async () => {
    const adapter = new SignalAdapter();
    await adapter.initialize({
      accountId: 'sig-qr-mock',
      userId: 'user-1',
      channelId: 'signal',
      accountIdentifier: '+14155550100',
      credentials: {
        rpcUrl: 'http://127.0.0.1:8080/api/v1/rpc',
        authToken: 'mock_token'
      }
    });

    const started = await adapter.startSecondaryDeviceQrPairing('sig-qr-mock');
    expect(started.status).toBe('PENDING_PAIRING');
    expect(started.provisioningUri).toMatch(/^sgnl:\/\/linkdevice\?uuid=.+&pub_key=.+$/);

    const finished = await adapter.finishSecondaryDeviceQrPairing('sig-qr-mock', started.sessionId);
    expect(finished.status).toBe('ACTIVE');
  });

  it('dispatches offline-sender E2EE JSON-RPC 2.0 send requests and validates E.164', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as JsonRpcRequest;
      expect(body.jsonrpc).toBe('2.0');
      expect(body.method).toBe('send');
      expect(body.params).toEqual({
        account: '+14155550100',
        recipient: ['+14155550123'],
        message: 'Encrypted reminder'
      });
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { timestamp: 1760000000123 }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const adapter = new SignalAdapter({ fetchFn: fetchMock });
    await adapter.initialize({
      accountId: 'sig-live',
      userId: 'user-1',
      channelId: 'signal',
      accountIdentifier: '+14155550100',
      credentials: {
        rpcUrl: 'http://100.64.0.10:8080/api/v1/rpc',
        account: '+14155550100'
      }
    });

    const badRecipient = await adapter.validateRecipient('sig-live', '4155550123');
    expect(badRecipient.isValid).toBe(false);

    const receipt = await adapter.sendMessage({
      id: 'job-sig-1',
      userId: 'user-1',
      channelAccountId: 'sig-live',
      channelId: 'signal',
      recipientId: '+14155550123',
      payload: { text: 'Encrypted reminder' },
      scheduledFor: new Date(),
      timezone: 'UTC',
      idempotencyKey: 'idemp-sig-1',
      retryCount: 0
    });

    expect(receipt.status).toBe('SENT');
    expect(receipt.externalMessageId).toBe('sig-1760000000123');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
