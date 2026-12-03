import { describe, it, expect, vi } from 'vitest';
import {
  WhatsAppCloudApiAdapter,
  MetaApiError,
  TEMPLATE_LOCALE,
  buildHybridNotifyAliceTemplate,
  buildHybridDispatchCardTemplate,
  buildHybridEscalationTemplate,
  buildScheduledRelayTemplate,
  buildScheduledCancelledTemplate,
  buildConfirmationButtons,
  buildCollisionDisambiguationButtons,
  formatMaskedPhone,
  buildWaMeLink
} from '../src/index.js';

describe('WhatsApp Cloud API v22.0 Templates & Helpers', () => {
  it('formats masked phone numbers and wa.me links', () => {
    expect(formatMaskedPhone('+919876512345')).toBe('+91-98XXX-12345');
    expect(buildWaMeLink('+919876512345', 'Hello Bob!')).toBe(
      'https://wa.me/919876512345?text=Hello%20Bob!'
    );
  });

  it('builds all 5 reconciled UTILITY templates with en_US locale', () => {
    const t1 = buildHybridNotifyAliceTemplate({
      recipient: 'Bob',
      messageText: 'Meet at 5',
      clockTime: '9:00 AM',
      jobId: 'job-1'
    });
    expect(t1.name).toBe('hybrid_notify_alice_v1');
    expect(t1.language.code).toBe(TEMPLATE_LOCALE);
    expect(t1.components[0].parameters).toHaveLength(3);
    expect(t1.components.filter((c) => c.sub_type === 'quick_reply')).toHaveLength(2);

    const t2 = buildHybridDispatchCardTemplate({
      recipient: 'Bob',
      clockTime: '9:00 AM',
      recipientE164: '+919876512345',
      plaintext: 'Hi Bob',
      jobId: 'job-2'
    });
    expect(t2.name).toBe('hybrid_dispatch_card_v1');
    expect(t2.language.code).toBe('en_US');
    expect(t2.components[0].parameters).toHaveLength(2);
    expect(t2.components[1]).toMatchObject({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: '919876512345?text=Hi%20Bob' }]
    });
    expect(t2.components[2]).toMatchObject({
      type: 'button',
      sub_type: 'quick_reply',
      index: '1'
    });

    const t3 = buildHybridEscalationTemplate({
      recipient: 'Bob',
      clockTime: '9:00 AM',
      recipientE164: '+919876512345',
      plaintext: 'Hi Bob',
      jobId: 'job-3'
    });
    expect(t3.name).toBe('hybrid_escalation_v1');
    expect(t3.language.code).toBe('en_US');
    expect(t3.components[0].parameters).toHaveLength(2);
    expect(t3.components[1].sub_type).toBe('url');
    expect(t3.components.filter((c) => c.sub_type === 'quick_reply')).toHaveLength(2);

    const t4 = buildScheduledRelayTemplate({
      senderName: 'Alice',
      senderE164: '+919876512345',
      plaintext: 'Scheduled hello',
      senderFirstName: 'Alice',
      jobId: 'job-4'
    });
    expect(t4.name).toBe('scheduled_relay_v1');
    expect(t4.language.code).toBe('en_US');
    expect(t4.components[0].parameters).toEqual([
      { type: 'text', text: 'Alice (+91-98XXX-12345)' },
      { type: 'text', text: 'Scheduled hello' },
      { type: 'text', text: 'Alice' }
    ]);
    expect(t4.components[1].sub_type).toBe('quick_reply');

    const t5 = buildScheduledCancelledTemplate({
      recipient: 'Bob',
      scheduledTime: '9:00 AM'
    });
    expect(t5.name).toBe('scheduled_cancelled_v1');
    expect(t5.language.code).toBe('en_US');
    expect(t5.components[0].parameters).toHaveLength(2);
  });

  it('builds interactive confirmation and collision disambiguation buttons', () => {
    const confirm = buildConfirmationButtons('uuid-123');
    expect(confirm.map((b) => b.reply.id)).toEqual([
      'TOGGLE_FALLBACK_OFF:uuid-123',
      'CANCEL_JOB:uuid-123'
    ]);

    const disambig = buildCollisionDisambiguationButtons({
      firstLabel: 'Bob Work',
      firstId: 'PICK:1',
      secondLabel: 'Bob Home',
      secondId: 'PICK:2',
      bothId: 'PICK:BOTH'
    });
    expect(disambig).toHaveLength(3);
    expect(disambig[2].reply.title).toBe('3️⃣ Both');
  });
});

describe('WhatsAppCloudApiAdapter HTTP Dispatch', () => {
  it('sends template with biz_opaque_callback_data and returns wamid', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ messages: [{ id: 'wamid.HBgMOTE5ODc2NTEyMzQ1' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    const adapter = new WhatsAppCloudApiAdapter({
      baseUrl: 'https://graph.facebook.com',
      apiVersion: 'v22.0',
      phoneNumberId: '123456789',
      systemUserToken: 'test-token',
      fetchImpl: mockFetch as unknown as typeof fetch
    });

    const tpl = buildScheduledCancelledTemplate({ recipient: 'Bob', scheduledTime: '9:00 AM' });
    const result = await adapter.sendTemplate('+919876512345', tpl, 'idem-key-1');

    expect(result.wamid).toBe('wamid.HBgMOTE5ODc2NTEyMzQ1');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v22.0/123456789/messages');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json'
    });
    const parsedBody = JSON.parse(init.body as string);
    expect(parsedBody).toMatchObject({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '+919876512345',
      type: 'template',
      biz_opaque_callback_data: 'idem-key-1'
    });
  });

  it('parses MetaApiError with code and fbtrace_id on non-2xx responses', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: 131051,
            message: 'Unsupported message type',
            fbtrace_id: 'trace-xyz-999'
          }
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const adapter = new WhatsAppCloudApiAdapter({
      phoneNumberId: '123456789',
      systemUserToken: 'test-token',
      fetchImpl: mockFetch as unknown as typeof fetch
    });

    await expect(adapter.sendText('+919876512345', 'Hello')).rejects.toMatchObject({
      name: 'MetaApiError',
      status: 400,
      code: 131051,
      fbtraceId: 'trace-xyz-999'
    } satisfies Partial<MetaApiError>);
  });

  it('fetches phone number quality rating', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: '123456789', quality_rating: 'GREEN' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    const adapter = new WhatsAppCloudApiAdapter({
      phoneNumberId: '123456789',
      systemUserToken: 'test-token',
      fetchImpl: mockFetch as unknown as typeof fetch
    });

    const rating = await adapter.getPhoneNumberQualityRating();
    expect(rating).toBe('GREEN');
    expect(mockFetch.mock.calls[0][0]).toBe(
      'https://graph.facebook.com/v22.0/123456789?fields=quality_rating'
    );
  });
});
