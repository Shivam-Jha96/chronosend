import { describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import {
  CONTENT_SECURITY_POLICY,
  ChronosendPortalClient,
  PortalApiError,
  TIER_POLICIES,
  createDefaultDashboardState,
  createWebDashboardServer,
  escapeHtml,
  filterAndGroupCalendarEntries,
  getInitialDashboardStats,
  previewBulkCsvRows,
  renderDashboardAppHtml,
  type CalendarScheduleEntry,
  type DashboardStats,
  type DashboardViewState
} from '../../apps/web-dashboard/src/index.js';

describe('M7 / EPIC-11 (@chronosend/web-dashboard)', () => {
  it('preserves backward-compatible DashboardStats export', () => {
    const stats: DashboardStats = getInitialDashboardStats();
    expect(stats.totalScheduled).toBe(0);
    expect(stats.totalDelivered).toBe(0);
    expect(stats.activeChannels).toContain('whatsapp-cloud-api');
  });

  it('filters and groups calendar entries accurately across IANA timezones', () => {
    const entries: CalendarScheduleEntry[] = [
      {
        id: 'sch-ny',
        channelId: 'whatsapp-cloud-api',
        recipientLabel: 'Alice',
        scheduledAtUtc: '2026-06-02T01:30:00.000Z',
        localFormattedTime: '',
        timeZone: 'UTC',
        status: 'PENDING',
        recurrenceRule: 'FREQ=DAILY',
        autoFallback: true
      },
      {
        id: 'sch-dc',
        channelId: 'discord',
        recipientLabel: '#alerts',
        scheduledAtUtc: '2026-06-02T15:00:00.000Z',
        localFormattedTime: '',
        timeZone: 'UTC',
        status: 'SENT_VIA_BOT',
        autoFallback: false
      }
    ];

    const nyGroups = filterAndGroupCalendarEntries(entries, {
      channelId: 'whatsapp-cloud-api',
      status: 'PENDING',
      searchQuery: 'alice',
      timeZone: 'America/New_York'
    });

    expect(nyGroups).toHaveLength(1);
    // 2026-06-02T01:30Z in EDT (UTC-4) is 2026-06-01 21:30
    expect(nyGroups[0].dateKey).toBe('2026-06-01');
    expect(nyGroups[0].timeZone).toBe('America/New_York');
    expect(nyGroups[0].entries).toHaveLength(1);
    expect(nyGroups[0].entries[0].localFormattedTime).toContain('21:30');

    const tokyoGroups = filterAndGroupCalendarEntries(entries, {
      channelId: 'whatsapp-cloud-api',
      timeZone: 'Asia/Tokyo'
    });
    // 2026-06-02T01:30Z in JST (UTC+9) is 2026-06-02 10:30
    expect(tokyoGroups[0].dateKey).toBe('2026-06-02');
    expect(tokyoGroups[0].entries[0].localFormattedTime).toContain('10:30');
  });

  it('previews bulk CSV rows and flags/neutralizes formula injection attempts', () => {
    const csv = [
      'recipient,channel_id,scheduled_at,message',
      '+15550100001,whatsapp-cloud-api,2026-06-05T10:00:00Z,Hello team',
      '+15550100002,viber,2026-06-05T11:00:00Z,"=CMD|\' /C calc\'!A0"',
      '+15550100003,discord,not-a-date,@SUM(A1:A2)',
      'incomplete-row'
    ].join('\n');

    const preview = previewBulkCsvRows(csv);
    expect(preview.totalRows).toBe(4);
    expect(preview.validRows).toBe(2);
    expect(preview.rejectedRows).toBe(2);
    expect(preview.hasFormulaWarning).toBe(true);
    expect(preview.sanitizedFormulaCount).toBe(2);
    expect(preview.rows[1].sanitized).toBe(true);
    expect(preview.rows[1].message.startsWith("'=CMD")).toBe(true);
    expect(preview.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it('wires ChronosendPortalClient endpoints and SSE descriptor cleanly', async () => {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/v1/channels')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith('/api/v1/channels/signal/pair') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            channelId: 'signal',
            status: 'PENDING_PAIRING',
            pairingUri: 'sgnl://linkdevice?uuid=abc'
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/v1/schedules?channelId=discord')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith('/api/v1/schedules/bulk-csv') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            batchId: 'b-1',
            totalRows: 1,
            acceptedRows: 1,
            rejectedRows: 0,
            sanitizedFormulaCount: 0,
            status: 'STREAMING'
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ error: 'Boom' }), { status: 500 });
    });

    const client = new ChronosendPortalClient({
      baseUrl: 'https://portal.chronosend.test',
      fetchImpl: fetchMock
    });

    expect(await client.listChannels()).toEqual([]);
    const pair = await client.requestSignalPairing('acct-1');
    expect(pair.pairingUri).toBe('sgnl://linkdevice?uuid=abc');
    expect(await client.listSchedules({ channelId: 'discord' })).toEqual([]);
    const batch = await client.uploadBulkCsv('a,b,2026-06-01T00:00:00Z,hi');
    expect(batch.status).toBe('STREAMING');

    const sse = client.getEventsStreamDescriptor();
    expect(sse.url).toBe('https://portal.chronosend.test/api/v1/events/stream');
    expect(sse.withCredentials).toBe(true);

    await expect(
      client.createSchedule({
        channelId: 'whatsapp-cloud-api',
        recipientId: '+15550100001',
        text: 'test',
        scheduledAtUtc: '2026-06-05T10:00:00Z',
        timeZone: 'UTC'
      })
    ).rejects.toThrow(PortalApiError);
  });

  it('renders all 4 EPIC-11 modules with Signal QR modal, calendar, SSE CSV, and billing gauges', () => {
    const state: DashboardViewState = {
      ...createDefaultDashboardState('overview'),
      timeZone: 'America/New_York',
      signalPairingUri: 'sgnl://linkdevice?uuid=test-uuid&pub_key=test-key',
      csvPreview: previewBulkCsvRows(
        'recipient,channel_id,scheduled_at,message\n+15550100001,whatsapp-cloud-api,2026-06-05T10:00:00Z,=1+1'
      ),
      subscription: {
        tier: 'PRO',
        used24h: 25,
        limit24h: TIER_POLICIES.PRO.limit24h,
        usedMonthly: 300,
        limitMonthly: TIER_POLICIES.PRO.limitMonthly,
        stripeCustomerPortalUrl: 'https://billing.stripe.com/p/session/test'
      }
    };

    const html = renderDashboardAppHtml(state);

    // Module 1: Channels & Signal QR modal
    expect(html).toContain('data-module="channels"');
    expect(html).toContain('data-signal-qr-modal="true"');
    expect(html).toContain('sgnl://linkdevice?uuid=test-uuid&amp;pub_key=test-key');

    // Module 2: Calendar
    expect(html).toContain('data-module="calendar"');
    expect(html).toContain('America/New_York');
    expect(html).toContain('data-recurrence-badge="true"');

    // Module 3: Bulk CSV + formula warning + SSE wiring
    expect(html).toContain('data-module="bulk-csv"');
    expect(html).toContain('data-formula-warning="true"');
    expect(html).toContain("new EventSource('/api/v1/events/stream')");

    // Module 4: Billing tiers & Stripe portal
    expect(html).toContain('data-module="billing"');
    expect(html).toContain('data-tier="FREE"');
    expect(html).toContain('data-tier="PRO"');
    expect(html).toContain('data-tier="BUSINESS"');
    expect(html).toContain('25 / 100 (25%)');
    expect(html).toContain('https://billing.stripe.com/p/session/test');
  });

  it('strictly escapes XSS payloads and blocks javascript: URLs', () => {
    const xssPayload = '<script>alert(1)</script>" onclick="evil()';
    expect(escapeHtml(xssPayload)).toBe(
      '&lt;script&gt;alert(1)&lt;/script&gt;&quot; onclick=&quot;evil()'
    );

    const state: DashboardViewState = {
      ...createDefaultDashboardState('calendar'),
      calendarEntries: [
        {
          id: 'xss-1',
          channelId: 'whatsapp-cloud-api',
          recipientLabel: xssPayload,
          scheduledAtUtc: '2026-06-02T12:00:00.000Z',
          localFormattedTime: '',
          timeZone: 'UTC',
          status: 'PENDING',
          recurrenceRule: '<img src=x onerror=alert(2)>',
          autoFallback: false
        }
      ],
      subscription: {
        tier: 'FREE',
        used24h: 1,
        limit24h: 5,
        usedMonthly: 1,
        limitMonthly: 20,
        stripeCustomerPortalUrl: 'javascript:alert(3)'
      }
    };

    const html = renderDashboardAppHtml(state);
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x onerror=alert(2)>');
    expect(html).not.toContain('href="javascript:alert(3)"');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('serves dashboard routes and /health with strict CSP headers over HTTP', async () => {
    const server = createWebDashboardServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}`;

      for (const route of ['/', '/channels', '/calendar?tz=America/New_York', '/bulk-csv', '/billing']) {
        const res = await fetch(`${base}${route}`);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.get('x-frame-options')).toBe('DENY');
        const text = await res.text();
        expect(text).toContain('Chronosend Control Plane');
      }

      const healthRes = await fetch(`${base}/health`);
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
      expect(await healthRes.json()).toEqual({ status: 'ok', service: 'web-dashboard' });

      const notFoundRes = await fetch(`${base}/does-not-exist`);
      expect(notFoundRes.status).toBe(404);

      const methodRes = await fetch(`${base}/health`, { method: 'POST' });
      expect(methodRes.status).toBe(405);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
