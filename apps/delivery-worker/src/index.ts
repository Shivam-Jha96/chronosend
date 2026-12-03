import { initializeAdapters } from './registry.js';
import { dbService, LeaseReaperFallbackLoop, LEASE_REAPER_ADVISORY_LOCK_KEY } from '@scheduler/database';
import { Logger } from '@scheduler/logger';

export { HybridLifecycleEngine } from './hybrid-lifecycle.engine.js';
export type {
  HybridLifecycleEngineDeps,
  FallbackOrExpiryResult,
  EngineTickResult
} from './hybrid-lifecycle.engine.js';
export { DeliveryWorkerProcessor, workerProcessor } from './worker.processor.js';

const logger = new Logger('WorkerBootstrap');

export async function startWorker(): Promise<{ fallbackReaper: LeaseReaperFallbackLoop | null }> {
  logger.info('Initializing Model C v4.4 HYBRID transport adapters...');
  initializeAdapters();

  let fallbackReaper: LeaseReaperFallbackLoop | null = null;
  if (process.env.ENABLE_ADVISORY_REAPER_FALLBACK === 'true') {
    await dbService.connect();
    fallbackReaper = new LeaseReaperFallbackLoop(dbService.getPool(), 10_000, (err) => {
      logger.error('Advisory-lock fallback lease reaper tick failed', err);
    });
    fallbackReaper.start();
    logger.info('Started leader-elected advisory-lock lease reaper fallback', {
      advisoryLockKey: LEASE_REAPER_ADVISORY_LOCK_KEY,
      intervalMs: 10_000
    });
  }

  logger.info('Delivery Worker pool ready for PostgreSQL 16+ CAS lease dispatch.');
  return { fallbackReaper };
}

if (process.env.NODE_ENV !== 'test') {
  startWorker().catch((err) => {
    logger.error('Delivery Worker bootstrap failed', err);
    process.exit(1);
  });
}
