import crypto from 'node:crypto';
import os from 'node:os';
import { loadConfig, type AppConfig } from '@chronosend/config';
import {
  AppDekKeyRing,
  AwsKmsProvider,
  HttpMockKmsProvider,
  KmsEnvelopeService,
  LocalDevKmsProvider,
  type KmsProvider,
} from '@chronosend/crypto';
import {
  dbService,
  LeaseReaperFallbackLoop,
  LEASE_REAPER_ADVISORY_LOCK_KEY,
} from '@chronosend/database';
import { WhatsAppCloudApiAdapter } from '@chronosend/adapter-whatsapp-cloud-api';
import { Logger } from '@chronosend/logger';
import { initializeAdapters } from './registry.js';
import { HybridLifecycleEngine } from './hybrid-lifecycle.engine.js';

export { HybridLifecycleEngine } from './hybrid-lifecycle.engine.js';
export type {
  HybridLifecycleEngineDeps,
  FallbackOrExpiryResult,
  EngineTickResult,
} from './hybrid-lifecycle.engine.js';
export { DeliveryWorkerProcessor, workerProcessor } from './worker.processor.js';

const logger = new Logger('WorkerBootstrap');

export function resolveWorkerAppDek(config: AppConfig): AppDekKeyRing {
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

export function resolveWorkerKmsProvider(config: AppConfig): KmsProvider {
  if (config.KMS_ENDPOINT_URL) {
    return new HttpMockKmsProvider({ baseUrl: config.KMS_ENDPOINT_URL });
  }
  if (config.NODE_ENV === 'production') {
    return new AwsKmsProvider();
  }
  return new LocalDevKmsProvider();
}

export interface StartedWorker {
  engine: HybridLifecycleEngine;
  fallbackReaper: LeaseReaperFallbackLoop | null;
  appDek: AppDekKeyRing;
  shutdown: () => Promise<void>;
}

export async function startWorker(): Promise<StartedWorker> {
  const config = loadConfig();
  logger.info('Initializing Model C v4.4 HYBRID transport adapters...');
  initializeAdapters();

  await dbService.connect();
  const pool = dbService.getPool();

  const appDek = resolveWorkerAppDek(config);
  const kmsProvider = resolveWorkerKmsProvider(config);
  const kmsEnvelope = new KmsEnvelopeService(kmsProvider, config.KMS_KEY_ID);

  const metaBaseUrl = config.MOCK_API_BASE_URL ?? config.META_GRAPH_API_BASE_URL;
  const waAdapter = new WhatsAppCloudApiAdapter({
    baseUrl: metaBaseUrl,
    apiVersion: config.META_GRAPH_API_VERSION,
    phoneNumberId: config.WABA_PHONE_NUMBER_ID,
    systemUserToken: config.META_SYSTEM_USER_TOKEN,
  });

  const workerId = `${os.hostname()}-${process.pid}`;
  const enableFallbackReaper = process.env.ENABLE_ADVISORY_REAPER_FALLBACK === 'true';

  const engine = new HybridLifecycleEngine({
    pool,
    adapter: waAdapter,
    kmsEnvelope,
    appDek,
    workerId,
    enableLeaseReaperFallback: false,
  });
  engine.start(config.WORKER_POLL_INTERVAL_MS);

  let fallbackReaper: LeaseReaperFallbackLoop | null = null;
  if (enableFallbackReaper) {
    fallbackReaper = new LeaseReaperFallbackLoop(pool, 10_000, (err) => {
      logger.error('Advisory-lock fallback lease reaper tick failed', err);
    });
    fallbackReaper.start();
    logger.info('Started leader-elected advisory-lock lease reaper fallback', {
      advisoryLockKey: LEASE_REAPER_ADVISORY_LOCK_KEY,
      intervalMs: 10_000,
    });
  }

  logger.info('Delivery Worker HybridLifecycleEngine started for PostgreSQL 16+ CAS lease dispatch.', {
    workerId,
    pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
  });

  const shutdown = async () => {
    logger.info('Shutting down Delivery Worker...');
    engine.stop();
    fallbackReaper?.stop();
    appDek.destroy();
    await dbService.disconnect();
  };

  return { engine, fallbackReaper, appDek, shutdown };
}

if (process.env.NODE_ENV !== 'test') {
  startWorker()
    .then(({ shutdown }) => {
      const handleSignal = (signal: string) => {
        logger.info(`Received ${signal}, initiating graceful worker shutdown`);
        shutdown()
          .then(() => process.exit(0))
          .catch((err) => {
            logger.error('Error during Delivery Worker shutdown', err);
            process.exit(1);
          });
      };
      process.once('SIGINT', () => handleSignal('SIGINT'));
      process.once('SIGTERM', () => handleSignal('SIGTERM'));
    })
    .catch((err) => {
      logger.error('Delivery Worker bootstrap failed', err);
      process.exit(1);
    });
}
