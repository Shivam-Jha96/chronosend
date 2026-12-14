import crypto from 'node:crypto';
import { loadConfig, type AppConfig } from '@chronosend/config';
import {
  AppDekKeyRing,
  AwsKmsProvider,
  HttpMockKmsProvider,
  KmsEnvelopeService,
  LocalDevKmsProvider,
  type KmsProvider,
} from '@chronosend/crypto';
import { dbService } from '@chronosend/database';
import { WhatsAppCloudApiAdapter } from '@chronosend/adapter-whatsapp-cloud-api';
import { ViberAdapter } from '@chronosend/adapter-viber';
import { DiscordAdapter } from '@chronosend/adapter-discord';
import { SignalAdapter } from '@chronosend/adapter-signal';
import { LineAdapter } from '@chronosend/adapter-line';
import { IMessageAdapter } from '@chronosend/adapter-imessage';
import { adapterRegistry } from '@chronosend/adapter-registry';
import { Logger } from '@chronosend/logger';
import { createGatewayMetrics } from './metrics.js';
import { createServer } from './server.js';
import { WabaQualityMonitorService } from './services/waba-quality-monitor.service.js';

const logger = new Logger('Bootstrap');

export function resolveAppDekKeyRing(config: AppConfig): AppDekKeyRing {
  if (config.APP_DEK_MAP) {
    return AppDekKeyRing.fromEnvJson(config.APP_DEK_MAP);
  }
  if (config.NODE_ENV === 'production') {
    throw new Error('APP_DEK_MAP is required in production');
  }
  const devDek = crypto
    .createHash('sha256')
    .update('chronosend-local-dev-app-dek-v1')
    .digest();
  return new AppDekKeyRing({ 1: devDek }, 1);
}

export function resolveKmsProvider(config: AppConfig): KmsProvider {
  if (config.KMS_ENDPOINT_URL) {
    return new HttpMockKmsProvider({ baseUrl: config.KMS_ENDPOINT_URL });
  }
  if (config.NODE_ENV === 'production') {
    return new AwsKmsProvider();
  }
  return new LocalDevKmsProvider();
}

export async function startGateway() {
  const config = loadConfig();
  await dbService.connect();
  const pool = dbService.getPool();

  const appDek = resolveAppDekKeyRing(config);
  const kmsProvider = resolveKmsProvider(config);
  const kmsEnvelope = new KmsEnvelopeService(kmsProvider, config.KMS_KEY_ID);

  const metrics = createGatewayMetrics();
  const metaBaseUrl = config.MOCK_API_BASE_URL ?? config.META_GRAPH_API_BASE_URL;
  const waAdapter = new WhatsAppCloudApiAdapter({
    baseUrl: metaBaseUrl,
    apiVersion: config.META_GRAPH_API_VERSION,
    phoneNumberId: config.WABA_PHONE_NUMBER_ID,
    systemUserToken: config.META_SYSTEM_USER_TOKEN,
    onRequestMetric: (ev) => {
      metrics.metaApiLatencyHistogram.observe({ operation: ev.operation }, ev.durationSeconds);
      if (!ev.ok && ev.errorCode) {
        metrics.metaErrorsCounter.inc({ code: ev.errorCode });
      }
    },
  });

  if (!adapterRegistry.has(waAdapter.channelId)) {
    adapterRegistry.register(waAdapter);
  }
  const omnichannelAdapters = [
    new ViberAdapter(),
    new DiscordAdapter(),
    new SignalAdapter(),
    new LineAdapter(),
    new IMessageAdapter(),
  ];
  for (const adapter of omnichannelAdapters) {
    if (!adapterRegistry.has(adapter.channelId)) {
      adapterRegistry.register(adapter);
    }
  }

  const qualityMonitor = new WabaQualityMonitorService(
    pool,
    waAdapter,
    appDek,
    {
      onDegradingTrend: () => {
        logger.warn('WABA quality degrading trend detected across 3 rolling windows');
      },
      onCircuitBreakerTripped: (rating) => {
        logger.error(`WABA quality circuit breaker tripped (rating=${rating})`);
      },
    },
  );

  const { fastify } = await createServer({
    metrics,
    pool,
    appDek,
    kmsEnvelope,
    blindIndexPepper: config.PHONE_PEPPER,
    jwtSecret: config.PHASE2_JWT_SECRET,
    stripeWebhookSecret: config.STRIPE_WEBHOOK_SECRET,
    whatsapp: {
      appSecret: config.META_APP_SECRET,
      verifyToken: config.META_VERIFY_TOKEN,
      pool,
      qualityMonitor,
      routerDeps: {
        pool,
        adapter: waAdapter,
        appDek,
        kmsEnvelope,
        nluEndpointUrl: config.NLU_ENDPOINT_URL,
        wabaPhoneE164: config.WABA_PHONE_E164,
        blindIndexPepper: config.PHONE_PEPPER,
        enablePhase2SlashCommands: config.ENABLE_PHASE2_SLASH_COMMANDS,
        enablePhase2Recurrence: config.ENABLE_PHASE2_RECURRENCE,
      },
    },
  });

  qualityMonitor.startPolling();

  await fastify.listen({ port: config.PORT, host: config.HOST });
  logger.info(
    `API Gateway listening on http://${config.HOST}:${config.PORT} (WhatsApp Cloud API webhook mounted at /webhooks/whatsapp)`,
  );

  const shutdown = async () => {
    logger.info('Shutting down API Gateway...');
    qualityMonitor.stopPolling();
    await fastify.close();
    appDek.destroy();
    await dbService.disconnect();
  };

  return { fastify, config, qualityMonitor, appDek, shutdown };
}

if (process.env.NODE_ENV !== 'test') {
  startGateway()
    .then(({ shutdown }) => {
      const handleSignal = (signal: string) => {
        logger.info(`Received ${signal}, initiating graceful shutdown`);
        shutdown()
          .then(() => process.exit(0))
          .catch((err) => {
            logger.error('Error during API Gateway shutdown', err);
            process.exit(1);
          });
      };
      process.once('SIGINT', () => handleSignal('SIGINT'));
      process.once('SIGTERM', () => handleSignal('SIGTERM'));
    })
    .catch((err) => {
      logger.error('Failed to start API Gateway', err);
      process.exit(1);
    });
}
