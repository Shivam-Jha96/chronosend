import Fastify from 'fastify';
import rateLimitPlugin from '@fastify/rate-limit';
import rawBodyPlugin from 'fastify-raw-body';
import { Registry } from 'prom-client';
import { loadConfig } from '@chronosend/config';
import { Logger } from '@chronosend/logger';
import { adapterRegistry } from '@chronosend/adapter-registry';
import type { AppDekKeyRing, KmsEnvelopeService } from '@chronosend/crypto';
import { tryRecordInboundWebhookEvent } from '@chronosend/database';
import crypto from 'node:crypto';
import {
  createGatewayMetrics,
  qualityRatingToNumeric,
  type GatewayMetrics,
} from './metrics.js';
import {
  registerWhatsAppWebhookRoutes,
  type WhatsAppRoutesConfig,
} from './webhooks/whatsapp.routes.js';
import { registerStripeWebhookRoutes } from './webhooks/stripe.routes.js';
import { registerPortalRoutes, type PortalDbPool } from './portal/portal.routes.js';
import {
  portalEventBus as defaultPortalEventBus,
  type PortalEventBus,
} from './portal/portal-event-bus.js';

export { createGatewayMetrics, qualityRatingToNumeric, type GatewayMetrics };
export { PortalEventBus, portalEventBus } from './portal/portal-event-bus.js';

const logger = new Logger('APIGateway');

export interface CreateServerDeps {
  whatsapp?: Omit<WhatsAppRoutesConfig, 'onAsyncError'>;
  metricsRegistry?: Registry;
  metrics?: GatewayMetrics;
  pool?: PortalDbPool;
  appDek?: AppDekKeyRing;
  kmsEnvelope?: KmsEnvelopeService;
  blindIndexPepper?: string;
  jwtSecret?: string;
  stripeWebhookSecret?: string;
  allowedOrigins?: string[];
  eventBus?: PortalEventBus;
  rateLimitMax?: number;
}

export async function createServer(deps?: CreateServerDeps) {
  const config = loadConfig();
  const fastify = Fastify({ logger: false });

  await fastify.register(rateLimitPlugin, {
    global: true,
    max: deps?.rateLimitMax ?? 600,
    timeWindow: '1 minute',
  });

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

  const eventBus = deps?.eventBus ?? defaultPortalEventBus;
  const resolvedPool = (deps?.pool ?? deps?.whatsapp?.pool) as PortalDbPool | undefined;

  // Dynamic Inbound Webhook Router for any channel (with rawBody HMAC/Ed25519 support)
  fastify.post(
    '/api/webhooks/:channelId',
    { config: { rawBody: true } },
    async (request, reply) => {
      const { channelId } = request.params as { channelId: string };
      if (!/^[a-z0-9-]{1,32}$/.test(channelId) || !adapterRegistry.has(channelId)) {
        reply.status(404);
        return { error: 'CHANNEL_ADAPTER_NOT_REGISTERED' };
      }

      const adapter = adapterRegistry.get(channelId);
      const registeredChannelId = adapter.channelId;
      logger.info(`Received inbound webhook for channel: ${registeredChannelId}`);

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

      const rawBody = (request as unknown as { rawBody?: Buffer | string }).rawBody;

      let result;
      try {
        result = await adapter.handleWebhook(request.body, headers, rawBody);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/signature|unauthorized|hmac|ed25519/i.test(message)) {
          return reply.status(401).send({
            error: 'INVALID_SIGNATURE',
            message,
          });
        }
        throw err;
      }

      if (result && result.actionTaken === 'INVALID_SIGNATURE') {
        return reply.status(401).send({
          error: 'INVALID_SIGNATURE',
          result,
        });
      }

      if (resolvedPool && result) {
        const eventIdHeader =
          headers['x-webhook-event-id'] ||
          headers['x-line-request-id'] ||
          headers['x-viber-content-signature'] ||
          '';
        const rawText =
          rawBody !== undefined
            ? Buffer.isBuffer(rawBody)
              ? rawBody.toString('utf8')
              : rawBody
            : typeof request.body === 'string'
              ? request.body
              : JSON.stringify(request.body ?? {});
        const payloadSha256 = crypto.createHash('sha256').update(rawText).digest('hex');
        const webhookEventId = eventIdHeader || `${registeredChannelId}:${payloadSha256.slice(0, 32)}`;
        try {
          await tryRecordInboundWebhookEvent(resolvedPool, {
            webhookEventId,
            source: registeredChannelId.toUpperCase(),
            eventType: result.actionTaken ?? 'WEBHOOK',
            payloadSha256,
          });
        } catch {
          logger.warn(`Failed to record inbound_webhook_events row for ${registeredChannelId}`);
        }
      }

      return { status: 'success', result };
    },
  );

  // Stripe billing webhook (rawBody HMAC-SHA256 + 300s replay window + idempotent dedupe)
  if (resolvedPool) {
    await registerStripeWebhookRoutes(fastify, {
      pool: resolvedPool,
      webhookSecret: deps?.stripeWebhookSecret ?? config.STRIPE_WEBHOOK_SECRET,
      eventBus,
    });
  }

  // M7 Portal Control-Plane API routes
  await registerPortalRoutes(fastify, {
    pool: resolvedPool,
    appDek: deps?.appDek ?? deps?.whatsapp?.routerDeps.appDek,
    kmsEnvelope: deps?.kmsEnvelope ?? deps?.whatsapp?.routerDeps.kmsEnvelope,
    blindIndexPepper:
      deps?.blindIndexPepper ?? deps?.whatsapp?.routerDeps.blindIndexPepper ?? config.PHONE_PEPPER,
    jwtSecret: deps?.jwtSecret ?? config.PHASE2_JWT_SECRET,
    allowedOrigins: deps?.allowedOrigins,
    eventBus,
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
