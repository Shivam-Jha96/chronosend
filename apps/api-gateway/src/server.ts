import Fastify from 'fastify';
import rawBodyPlugin from 'fastify-raw-body';
import { Registry } from 'prom-client';
import { loadConfig } from '@chronosend/config';
import { Logger } from '@chronosend/logger';
import { adapterRegistry } from '@chronosend/adapter-registry';
import {
  createGatewayMetrics,
  qualityRatingToNumeric,
  type GatewayMetrics,
} from './metrics.js';
import {
  registerWhatsAppWebhookRoutes,
  type WhatsAppRoutesConfig,
} from './webhooks/whatsapp.routes.js';

export { createGatewayMetrics, qualityRatingToNumeric, type GatewayMetrics };

const logger = new Logger('APIGateway');

export interface CreateServerDeps {
  whatsapp?: Omit<WhatsAppRoutesConfig, 'onAsyncError'>;
  metricsRegistry?: Registry;
  metrics?: GatewayMetrics;
}

export async function createServer(deps?: CreateServerDeps) {
  const config = loadConfig();
  const fastify = Fastify({ logger: false });

  await fastify.register(rawBodyPlugin, {
    field: 'rawBody',
    global: false,
    encoding: 'utf8',
    runFirst: true,
  });

  const metrics = deps?.metrics ?? createGatewayMetrics(deps?.metricsRegistry);
  const {
    registry,
    messagesScheduledCounter,
    personalSendsConfirmedCounter,
    optOutCounter,
    cascadeCancellationsCounter,
    idempotencyConflictsCounter,
    optOutDurationHistogram,
    metaApiLatencyHistogram,
    metaErrorsCounter,
    wabaQualityGauge,
  } = metrics;

  // Health check endpoint
  fastify.get('/health', async () => {
    return {
      status: 'ok',
      service: 'api-gateway',
      adapters: adapterRegistry.list(),
      timestamp: new Date().toISOString(),
    };
  });

  // Prometheus metrics endpoint
  fastify.get('/metrics', async (_request, reply) => {
    reply.type(registry.contentType);
    return registry.metrics();
  });

  if (deps?.whatsapp) {
    const waConfig: WhatsAppRoutesConfig = {
      ...deps.whatsapp,
      routerDeps: {
        ...deps.whatsapp.routerDeps,
        onOptOutMetric: (tier) => {
          optOutCounter.inc({ tier });
          deps.whatsapp?.routerDeps.onOptOutMetric?.(tier);
        },
        onCascadeCancelled: (tier, count) => {
          cascadeCancellationsCounter.inc({ tier }, count);
          deps.whatsapp?.routerDeps.onCascadeCancelled?.(tier, count);
        },
        onOptOutDuration: (tier, durationSeconds) => {
          optOutDurationHistogram.observe({ tier }, durationSeconds);
          deps.whatsapp?.routerDeps.onOptOutDuration?.(tier, durationSeconds);
        },
        onScheduleCreated: (mode) => {
          messagesScheduledCounter.inc({ mode });
          deps.whatsapp?.routerDeps.onScheduleCreated?.(mode);
        },
        onPersonalSendConfirmed: () => {
          personalSendsConfirmedCounter.inc();
          deps.whatsapp?.routerDeps.onPersonalSendConfirmed?.();
        },
      },
      onMetaErrorMetric: (code) => {
        metaErrorsCounter.inc({ code });
        deps.whatsapp?.onMetaErrorMetric?.(code);
      },
      onQualityRatingChange: (rating) => {
        wabaQualityGauge.set(qualityRatingToNumeric(rating));
        deps.whatsapp?.onQualityRatingChange?.(rating);
      },
      onIdempotencyConflict: (reason) => {
        idempotencyConflictsCounter.inc({ reason });
        deps.whatsapp?.onIdempotencyConflict?.(reason);
      },
      onAsyncError: (err) => {
        logger.error('Async webhook processing error', err);
      },
    };
    registerWhatsAppWebhookRoutes(fastify, waConfig);
  }

  // Dynamic Inbound Webhook Router for any channel
  fastify.post('/api/webhooks/:channelId', async (request, reply) => {
    const { channelId } = request.params as { channelId: string };
    logger.info(`Received inbound webhook for channel: ${channelId}`);

    if (!adapterRegistry.has(channelId)) {
      reply.status(404);
      return { error: `Channel adapter not registered: ${channelId}` };
    }

    const adapter = adapterRegistry.get(channelId);
    if (!adapter.handleWebhook) {
      return {
        status: 'acknowledged',
        message: 'Adapter has no custom webhook handler',
      };
    }

    const headers = Object.fromEntries(
      Object.entries(request.headers).map(([k, v]) => [
        k,
        Array.isArray(v) ? v.join(',') : v || '',
      ]),
    );

    const result = await adapter.handleWebhook(request.body, headers);
    return { status: 'success', result };
  });

  // Phase 1 Model C v4.4 HYBRID ingests schedules exclusively via verified Meta WhatsApp webhooks
  fastify.post('/api/schedules', async (_request, reply) => {
    return reply.status(501).send({
      error: 'NOT_IMPLEMENTED',
      message:
        'Direct REST schedule creation is disabled in Phase 1. Send signed Meta Cloud API webhooks to POST /webhooks/whatsapp.',
    });
  });

  return {
    fastify,
    config,
    metrics,
    messagesScheduledCounter,
    personalSendsConfirmedCounter,
    optOutCounter,
    cascadeCancellationsCounter,
    idempotencyConflictsCounter,
    optOutDurationHistogram,
    metaApiLatencyHistogram,
    metaErrorsCounter,
    wabaQualityGauge,
    registry,
  };
}
