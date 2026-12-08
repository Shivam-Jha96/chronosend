import Fastify from 'fastify';
import rawBodyPlugin from 'fastify-raw-body';
import { Counter, Gauge, Registry, collectDefaultMetrics } from 'prom-client';
import { loadConfig } from '@chronosend/config';
import { Logger } from '@chronosend/logger';
import { adapterRegistry } from '@chronosend/adapter-registry';
import {
  registerWhatsAppWebhookRoutes,
  type WhatsAppRoutesConfig,
} from './webhooks/whatsapp.routes.js';

const logger = new Logger('APIGateway');

export interface CreateServerDeps {
  whatsapp?: Omit<WhatsAppRoutesConfig, 'onAsyncError'>;
  metricsRegistry?: Registry;
}

function qualityRatingToNumeric(rating: string): number {
  switch (rating.toUpperCase()) {
    case 'GREEN':
      return 2;
    case 'YELLOW':
      return 1;
    case 'RED':
      return 0;
    default:
      return -1;
  }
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

  const registry = deps?.metricsRegistry ?? new Registry();
  if (!deps?.metricsRegistry) {
    collectDefaultMetrics({ register: registry });
  }

  const optOutCounter = new Counter({
    name: 'scheduler_opt_out_total',
    help: 'Total number of opt-outs processed by tier',
    labelNames: ['tier'] as const,
    registers: [registry],
  });

  const metaErrorsCounter = new Counter({
    name: 'scheduler_meta_errors_total',
    help: 'Total Meta Cloud API delivery status error codes observed on webhooks',
    labelNames: ['code'] as const,
    registers: [registry],
  });

  const wabaQualityGauge = new Gauge({
    name: 'scheduler_waba_quality_state',
    help: 'Current WABA phone number quality state (2=GREEN, 1=YELLOW, 0=RED, -1=UNKNOWN)',
    registers: [registry],
  });
  wabaQualityGauge.set(2);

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
      },
      onMetaErrorMetric: (code) => {
        metaErrorsCounter.inc({ code });
        deps.whatsapp?.onMetaErrorMetric?.(code);
      },
      onQualityRatingChange: (rating) => {
        wabaQualityGauge.set(qualityRatingToNumeric(rating));
        deps.whatsapp?.onQualityRatingChange?.(rating);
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
    optOutCounter,
    metaErrorsCounter,
    wabaQualityGauge,
    registry,
  };
}
