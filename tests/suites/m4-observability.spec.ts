import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  AppDekKeyRing,
  KmsEnvelopeService,
  LocalDevKmsProvider,
} from '@chronosend/crypto';
import * as db from '@chronosend/database';
import { WhatsAppCloudApiAdapter } from '@chronosend/adapter-whatsapp-cloud-api';

vi.mock('@chronosend/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@chronosend/database')>();
  return {
    ...actual,
    tryRecordInboundWebhookEvent: vi.fn(),
    upsertUserFromWebhook: vi.fn(),
    getActiveConversationState: vi.fn(),
    countActive24hSchedules: vi.fn(),
    countDistinctRecipientsForContentHash1h: vi.fn(),
    getConsentState: vi.fn(),
    createScheduledMessage: vi.fn(),
    confirmPersonalSend: vi.fn(),
    executeTier2GlobalOptOutTx: vi.fn(),
    claimDueDispatchCards: vi.fn(),
    expireUnconfirmedPersonalOnly: vi.fn(),
    isGlobalCircuitBreakerActive: vi.fn(),
    listCasEligibleFallbackCandidates: vi.fn(),
    claimBotRelayCasLease: vi.fn(),
    completeBotRelayAndShred: vi.fn(),
  };
});

import {
  createServer,
  qualityRatingToNumeric,
} from '../../apps/api-gateway/src/server.js';
import { routeInboundWhatsAppMessage } from '../../apps/api-gateway/src/webhooks/inbound-router.js';
import {
  createWorkerMetrics,
  startWorkerMetricsServer,
} from '../../apps/delivery-worker/src/metrics.js';
import { HybridLifecycleEngine } from '../../apps/delivery-worker/src/hybrid-lifecycle.engine.js';

const ROOT = process.cwd();

function readProjectFile(relPath: string): string {
  const fullPath = path.resolve(ROOT, relPath);
  expect(fs.existsSync(fullPath), `Expected file to exist: ${relPath}`).toBe(true);
  return fs.readFileSync(fullPath, 'utf8');
}

describe('Milestone M4 — Option A Self-Hosted Observability & 13 Metrics (EPIC-06)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('aligns scheduler_waba_quality_state encoding with scheduler_alerts.yml (0=GREEN, 1=YELLOW, 2=RED)', () => {
    expect(qualityRatingToNumeric('GREEN')).toBe(0);
    expect(qualityRatingToNumeric('YELLOW')).toBe(1);
    expect(qualityRatingToNumeric('RED')).toBe(2);
    expect(qualityRatingToNumeric('UNKNOWN')).toBe(-1);

    const alertsYml = readProjectFile('tests/observability/scheduler_alerts.yml');
    expect(alertsYml).toContain('scheduler_waba_quality_state == 0');
    expect(alertsYml).toContain('scheduler_waba_quality_state >= 1');
  });

  it('exposes all 13 canonical + auxiliary scheduler_* metrics across gateway and worker /metrics', async () => {
    const appDek = new AppDekKeyRing({ 1: Buffer.alloc(32, 0x11) }, 1);
    const kmsEnvelope = new KmsEnvelopeService(
      new LocalDevKmsProvider(Buffer.alloc(32, 0x22)),
      'local-dev-key',
    );
    const adapter = {
      sendText: vi.fn().mockResolvedValue({ wamid: 'wamid.text.1' }),
      sendTemplate: vi.fn().mockResolvedValue({ wamid: 'wamid.tpl.1' }),
      sendInteractiveButtons: vi.fn().mockResolvedValue({ wamid: 'wamid.btn.1' }),
    } as unknown as WhatsAppCloudApiAdapter;

    const mockPool = {} as db.DbPool;
    const srv = await createServer({
      whatsapp: {
        appSecret: 'secret',
        verifyToken: 'verify',
        pool: mockPool,
        routerDeps: {
          pool: mockPool,
          adapter,
          appDek,
          kmsEnvelope,
          nluEndpointUrl: 'http://nlu.local/parse',
          wabaPhoneE164: '+14155550000',
        },
      },
    });

    // Touch labeled gateway metrics so they render in Prometheus exposition
    srv.messagesScheduledCounter.inc({ mode: 'HYBRID' });
    srv.personalSendsConfirmedCounter.inc();
    srv.optOutCounter.inc({ tier: 'GLOBAL' });
    srv.cascadeCancellationsCounter.inc({ tier: 'GLOBAL' }, 2);
    srv.idempotencyConflictsCounter.inc({ reason: 'webhook_duplicate' });
    srv.optOutDurationHistogram.observe({ tier: 'GLOBAL' }, 0.02);
    srv.metaApiLatencyHistogram.observe({ operation: 'sendTemplate' }, 0.05);
    srv.metaErrorsCounter.inc({ code: '131051' });

    const gwRes = await srv.fastify.inject({ method: 'GET', url: '/metrics' });
    expect(gwRes.statusCode).toBe(200);

    const workerMetrics = createWorkerMetrics();
    workerMetrics.botFallbackDispatchedCounter.inc();
    workerMetrics.leaseClaimsCounter.inc();
    workerMetrics.leaseReclaimedCounter.inc(3);
    workerMetrics.idempotencyConflictsCounter.inc({
      reason: 'already_confirmed_personal',
    });
    workerMetrics.t0DispatchLatencyHistogram.observe(0.12);
    workerMetrics.metaApiLatencyHistogram.observe({ operation: 'sendTemplate' }, 0.08);
    workerMetrics.metaErrorsCounter.inc({ code: '131056' });

    const workerServer = await startWorkerMetricsServer(
      workerMetrics.registry,
      0,
      '127.0.0.1',
    );
    const addr = workerServer.address();
    expect(addr && typeof addr === 'object').toBe(true);
    const port = (addr as { port: number }).port;

    const workerMetricsRes = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(workerMetricsRes.status).toBe(200);
    const workerBody = await workerMetricsRes.text();

    const workerHealthRes = await fetch(`http://127.0.0.1:${port}/health`);
    expect(workerHealthRes.status).toBe(200);

    const combinedMetrics = `${gwRes.body}\n${workerBody}`;
    const expectedAll13Metrics = [
      'scheduler_messages_scheduled_total',
      'scheduler_personal_sends_confirmed_total',
      'scheduler_bot_fallback_dispatched_total',
      'scheduler_opt_out_total',
      'scheduler_cascade_cancellations_total',
      'scheduler_worker_lease_claims_total',
      'scheduler_worker_lease_reclaimed_total',
      'scheduler_idempotency_conflicts_total',
      'scheduler_t0_dispatch_latency_seconds_bucket',
      'scheduler_opt_out_processing_duration_seconds_bucket',
      'scheduler_meta_api_latency_seconds_bucket',
      'scheduler_meta_errors_total',
      'scheduler_waba_quality_state',
    ];

    for (const metricName of expectedAll13Metrics) {
      expect(combinedMetrics).toContain(metricName);
    }

    await new Promise<void>((resolve) => workerServer.close(() => resolve()));
    await srv.fastify.close();
  });

  it('records gateway metrics from router & opt-out flows and worker metrics from HybridLifecycleEngine', async () => {
    const appDek = new AppDekKeyRing({ 1: Buffer.alloc(32, 0x33) }, 1);
    const kmsEnvelope = new KmsEnvelopeService(
      new LocalDevKmsProvider(Buffer.alloc(32, 0x44)),
      'local-dev-key',
    );
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/parse-schedule')) {
        return new Response(
          JSON.stringify({
            intent: 'SCHEDULE_RELAY',
            recipient_name: 'Bob',
            recipient_e164: '+14155550199',
            scheduled_at_iso: new Date(Date.now() + 30 * 60_000).toISOString(),
            message_body: 'Check-in',
            confidence: 0.96,
            validation: { is_valid: true, missing_fields: [], errors: [] },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.meta.1' }] }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const srv = await createServer();
    const waAdapter = new WhatsAppCloudApiAdapter({
      baseUrl: 'http://mock.local',
      phoneNumberId: '1555',
      systemUserToken: 'tok',
      fetchImpl: fetchMock,
      onRequestMetric: (ev) => {
        srv.metaApiLatencyHistogram.observe({ operation: ev.operation }, ev.durationSeconds);
      },
    });

    const mockPool = {} as db.DbPool;
    vi.mocked(db.upsertUserFromWebhook).mockResolvedValue({
      id: 'u1',
      sender_phone_hash: 'h1',
      sender_phone_encrypted: appDek.encryptProfileField('+14155550100'),
      sender_name_encrypted: appDek.encryptProfileField('Alice'),
      timezone: 'UTC',
      monthly_scheduled_count: 0,
    } as db.UserRow);
    vi.mocked(db.getActiveConversationState).mockResolvedValue(null);
    vi.mocked(db.countActive24hSchedules).mockResolvedValue(0);
    vi.mocked(db.countDistinctRecipientsForContentHash1h).mockResolvedValue(0);
    vi.mocked(db.getConsentState).mockResolvedValue('OPTED_IN');
    vi.mocked(db.createScheduledMessage).mockResolvedValue({
      id: 'sched-1',
      dispatch_mode: 'HYBRID',
    } as db.ScheduledMessageRow);
    vi.mocked(db.confirmPersonalSend).mockResolvedValue({
      id: 'sched-1',
    } as db.ScheduledMessageRow);
    vi.mocked(db.executeTier2GlobalOptOutTx).mockResolvedValue([
      {
        id: 'sched-2',
        sender_phone_encrypted: appDek.encryptProfileField('+14155550100'),
        scheduled_at: new Date(),
      },
      {
        id: 'sched-3',
        sender_phone_encrypted: appDek.encryptProfileField('+14155550100'),
        scheduled_at: new Date(),
      },
    ] as any);

    const routerDeps = {
      pool: mockPool,
      adapter: waAdapter,
      appDek,
      kmsEnvelope,
      nluEndpointUrl: 'http://mock.local/parse-schedule',
      wabaPhoneE164: '+14155550000',
      fetchImpl: fetchMock,
      onOptOutMetric: (tier: 'GLOBAL' | 'PER_SENDER') => srv.optOutCounter.inc({ tier }),
      onCascadeCancelled: (tier: 'GLOBAL' | 'PER_SENDER', count: number) =>
        srv.cascadeCancellationsCounter.inc({ tier }, count),
      onOptOutDuration: (tier: 'GLOBAL' | 'PER_SENDER', d: number) =>
        srv.optOutDurationHistogram.observe({ tier }, d),
      onScheduleCreated: (mode: string) => srv.messagesScheduledCounter.inc({ mode }),
      onPersonalSendConfirmed: () => srv.personalSendsConfirmedCounter.inc(),
    };

    await routeInboundWhatsAppMessage(routerDeps, {
      id: 'm1',
      from: '14155550100',
      type: 'text',
      timestamp: '1700000000',
      text: { body: 'Remind Bob tomorrow' },
    });
    await routeInboundWhatsAppMessage(routerDeps, {
      id: 'm2',
      from: '14155550100',
      type: 'interactive',
      timestamp: '1700000001',
      interactive: {
        type: 'button_reply',
        button_reply: { id: 'SENT_VIA_PERSONAL:sched-1', title: 'Sent' },
      },
    });
    await routeInboundWhatsAppMessage(routerDeps, {
      id: 'm3',
      from: '14155550199',
      type: 'text',
      timestamp: '1700000002',
      text: { body: 'STOP' },
    });

    const gwRes = await srv.fastify.inject({ method: 'GET', url: '/metrics' });
    expect(gwRes.body).toContain('scheduler_messages_scheduled_total{mode="HYBRID"} 1');
    expect(gwRes.body).toContain('scheduler_personal_sends_confirmed_total 1');
    expect(gwRes.body).toContain('scheduler_opt_out_total{tier="GLOBAL"} 1');
    expect(gwRes.body).toContain('scheduler_cascade_cancellations_total{tier="GLOBAL"} 2');
    expect(gwRes.body).toContain('scheduler_opt_out_processing_duration_seconds_count{tier="GLOBAL"} 1');
    expect(gwRes.body).toContain('scheduler_meta_api_latency_seconds_count{operation="sendInteractiveButtons"} 1');

    // Verify worker engine double-send CAS conflict metric
    const workerMetrics = createWorkerMetrics();
    const workerPool = {
      query: vi.fn().mockResolvedValue({
        rows: [
          {
            status: 'SENT_VIA_PERSONAL',
            personal_send_confirmed_at: new Date(),
          },
        ],
      }),
    } as any;

    const engine = new HybridLifecycleEngine({
      pool: workerPool,
      adapter: { sendTemplate: vi.fn().mockResolvedValue({ wamid: 'w1' }) },
      kmsEnvelope,
      appDek,
      workerId: 'w-obs',
      metrics: workerMetrics,
    });

    vi.mocked(db.expireUnconfirmedPersonalOnly).mockResolvedValueOnce([]);
    vi.mocked(db.isGlobalCircuitBreakerActive).mockResolvedValueOnce(false);
    vi.mocked(db.listCasEligibleFallbackCandidates).mockResolvedValueOnce([
      { id: 'race-msg', version: 1 } as any,
    ]);
    vi.mocked(db.claimBotRelayCasLease).mockResolvedValueOnce(null);

    await engine.processDueFallbackOrExpiry();
    const workerMetricsText = await workerMetrics.registry.metrics();
    expect(workerMetricsText).toContain(
      'scheduler_idempotency_conflicts_total{reason="already_confirmed_personal"} 1',
    );

    await srv.fastify.close();
  });

  it('provisions Option A self-hosted Prometheus, Alertmanager, Loki, Grafana OSS & all 6 runbooks', () => {
    const promYml = readProjectFile('infra/lean-vps/observability/prometheus.yml');
    expect(promYml).toContain('/metrics');
    expect(promYml).toContain('alertmanager:9093');
    expect(promYml).toContain('scheduler_alerts.yml');
    expect(promYml).toContain('prometheus-finops.rules');

    const amYml = readProjectFile('infra/lean-vps/observability/alertmanager.yml');
    expect(amYml).toContain('severity = "P1"');
    expect(amYml).toContain('WABACircuitBreakerTripped');

    const obsCompose = readProjectFile(
      'infra/lean-vps/observability/docker-compose.observability.yml',
    );
    expect(obsCompose).toContain('127.0.0.1:9090:9090');
    expect(obsCompose).toContain('127.0.0.1:9093:9093');
    expect(obsCompose).toContain('127.0.0.1:3100:3100');
    expect(obsCompose).toContain('127.0.0.1:3001:3000');

    const rootCompose = readProjectFile('docker/docker-compose.yml');
    expect(rootCompose).toContain('profiles: ["observability"]');
    expect(rootCompose).toContain('127.0.0.1:3001:3000');

    const datasources = readProjectFile(
      'infra/lean-vps/observability/grafana/provisioning/datasources/datasources.yml',
    );
    expect(datasources).toContain('uid: chronosend-prometheus');
    expect(datasources).toContain('uid: chronosend-loki');

    const sloDashboard = JSON.parse(
      readProjectFile(
        'infra/lean-vps/observability/grafana/provisioning/dashboards/json/chronosend-slos-and-hybrid-ops.json',
      ),
    );
    expect(sloDashboard.uid).toBe('chronosend-m4-slos');
    expect(sloDashboard.panels.length).toBeGreaterThanOrEqual(8);

    const finopsDashboard = JSON.parse(
      readProjectFile(
        'infra/lean-vps/observability/grafana/provisioning/dashboards/json/chronosend-finops-unit-economics.json',
      ),
    );
    expect(finopsDashboard.uid).toBe('chronosend-m4-finops');
    expect(finopsDashboard.panels.length).toBeGreaterThanOrEqual(4);

    for (const rb of [
      'docs/runbooks/SOP-01.md',
      'docs/runbooks/SOP-02.md',
      'docs/runbooks/SOP-03.md',
      'docs/runbooks/SOP-04.md',
      'docs/runbooks/SOP-05.md',
      'docs/runbooks/FINOPS-01.md',
    ]) {
      const content = readProjectFile(rb);
      expect(content.length).toBeGreaterThan(100);
    }
  });
});
