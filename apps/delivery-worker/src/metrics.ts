import http from 'node:http';
import {
  Counter,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from 'prom-client';

export interface WorkerMetrics {
  registry: Registry;
  botFallbackDispatchedCounter: Counter;
  leaseClaimsCounter: Counter;
  leaseReclaimedCounter: Counter;
  idempotencyConflictsCounter: Counter<'reason'>;
  t0DispatchLatencyHistogram: Histogram;
  metaApiLatencyHistogram: Histogram<'operation'>;
  metaErrorsCounter: Counter<'code'>;
  misfiredRecurrencesCounter: Counter;
}

export function createWorkerMetrics(existingRegistry?: Registry): WorkerMetrics {
  const registry = existingRegistry ?? new Registry();
  if (!existingRegistry) {
    collectDefaultMetrics({ register: registry });
  }

  const botFallbackDispatchedCounter = new Counter({
    name: 'scheduler_bot_fallback_dispatched_total',
    help: 'Total Bot Relay fallback messages delivered and crypto-shredded',
    registers: [registry],
  });

  const leaseClaimsCounter = new Counter({
    name: 'scheduler_worker_lease_claims_total',
    help: 'Total CAS worker leases acquired for Bot Relay dispatch',
    registers: [registry],
  });

  const leaseReclaimedCounter = new Counter({
    name: 'scheduler_worker_lease_reclaimed_total',
    help: 'Total orphaned worker leases reclaimed by the 10s lease reaper',
    registers: [registry],
  });

  const idempotencyConflictsCounter = new Counter({
    name: 'scheduler_idempotency_conflicts_total',
    help: 'Total idempotency and CAS conflicts detected by the delivery worker',
    labelNames: ['reason'] as const,
    registers: [registry],
  });

  const t0DispatchLatencyHistogram = new Histogram({
    name: 'scheduler_t0_dispatch_latency_seconds',
    help: 'T0 dispatch card scheduling drift latency in seconds (SLO-1 p95 <= 1s)',
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
    registers: [registry],
  });

  const metaApiLatencyHistogram = new Histogram({
    name: 'scheduler_meta_api_latency_seconds',
    help: 'Meta WhatsApp Cloud API v22.0 outbound request latency in seconds',
    labelNames: ['operation'] as const,
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry],
  });

  const metaErrorsCounter = new Counter({
    name: 'scheduler_meta_errors_total',
    help: 'Total Meta Cloud API delivery error codes observed by delivery worker',
    labelNames: ['code'] as const,
    registers: [registry],
  });

  const misfiredRecurrencesCounter = new Counter({
    name: 'scheduler_recurrence_misfired_total',
    help: 'Total recurring occurrences skipped/fast-forwarded as MISFIRED after outage or expiry',
    registers: [registry],
  });

  return {
    registry,
    botFallbackDispatchedCounter,
    leaseClaimsCounter,
    leaseReclaimedCounter,
    idempotencyConflictsCounter,
    t0DispatchLatencyHistogram,
    metaApiLatencyHistogram,
    metaErrorsCounter,
    misfiredRecurrencesCounter,
  };
}

export async function startWorkerMetricsServer(
  registry: Registry,
  port: number,
  host = '0.0.0.0',
): Promise<http.Server> {
  const server = http.createServer(async (req, res) => {
    const url = req.url?.split('?')[0];
    if (req.method === 'GET' && url === '/metrics') {
      try {
        const body = await registry.metrics();
        res.writeHead(200, { 'Content-Type': registry.contentType });
        res.end(body);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }

    if (req.method === 'GET' && url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          service: 'delivery-worker',
          timestamp: new Date().toISOString(),
        }),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  return server;
}
