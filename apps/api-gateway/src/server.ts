import Fastify from 'fastify';
import rawBodyPlugin from 'fastify-raw-body';
import { Counter, Registry, collectDefaultMetrics } from 'prom-client';
import { loadConfig } from '@scheduler/config';
import { Logger } from '@scheduler/logger';
import { adapterRegistry } from '@scheduler/adapter-registry';
import {
  registerWhatsAppWebhookRoutes,
  type WhatsAppRoutesConfig,
} from './webhooks/whatsapp.routes.js';

const logger = new Logger('APIGateway');

export interface CreateServerDeps {
  whatsapp?: Omit<WhatsAppRoutesConfig, 'onAsyncError'>;
  metricsRegistry?: Registry;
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

  // Schedule creation REST endpoint
  fastify.post('/api/schedules', async () => {
    return {
      status: 'accepted',
      scheduleId: `sched-${Date.now()}`,
      message: 'Message scheduled successfully',
    };
  });

  return { fastify, config, optOutCounter, registry };
}
