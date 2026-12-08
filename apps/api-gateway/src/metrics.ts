import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from 'prom-client';

export interface GatewayMetrics {
  registry: Registry;
  messagesScheduledCounter: Counter<'mode'>;
  personalSendsConfirmedCounter: Counter;
  optOutCounter: Counter<'tier'>;
  cascadeCancellationsCounter: Counter<'tier'>;
  idempotencyConflictsCounter: Counter<'reason'>;
  optOutDurationHistogram: Histogram<'tier'>;
  metaApiLatencyHistogram: Histogram<'operation'>;
  metaErrorsCounter: Counter<'code'>;
  wabaQualityGauge: Gauge;
}

export function qualityRatingToNumeric(rating: string): number {
  switch (rating.toUpperCase()) {
    case 'GREEN':
      return 0;
    case 'YELLOW':
      return 1;
    case 'RED':
      return 2;
    default:
      return -1;
  }
}

export function createGatewayMetrics(existingRegistry?: Registry): GatewayMetrics {
  const registry = existingRegistry ?? new Registry();
  if (!existingRegistry) {
    collectDefaultMetrics({ register: registry });
  }

  const messagesScheduledCounter = new Counter({
    name: 'scheduler_messages_scheduled_total',
    help: 'Total scheduled messages created by dispatch mode',
    labelNames: ['mode'] as const,
    registers: [registry],
  });

  const personalSendsConfirmedCounter = new Counter({
    name: 'scheduler_personal_sends_confirmed_total',
    help: 'Total personal P2P sends confirmed by sender',
    registers: [registry],
  });

  const optOutCounter = new Counter({
    name: 'scheduler_opt_out_total',
    help: 'Total number of opt-outs processed by tier',
    labelNames: ['tier'] as const,
    registers: [registry],
  });

  const cascadeCancellationsCounter = new Counter({
    name: 'scheduler_cascade_cancellations_total',
    help: 'Total scheduled messages cascade-cancelled during opt-out execution',
    labelNames: ['tier'] as const,
    registers: [registry],
  });

  const idempotencyConflictsCounter = new Counter({
    name: 'scheduler_idempotency_conflicts_total',
    help: 'Total idempotency and CAS conflicts detected across webhook and dispatch guards',
    labelNames: ['reason'] as const,
    registers: [registry],
  });

  const optOutDurationHistogram = new Histogram({
    name: 'scheduler_opt_out_processing_duration_seconds',
    help: 'End-to-end two-tier opt-out processing latency in seconds (SLO-2 <= 5s)',
    labelNames: ['tier'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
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
    help: 'Total Meta Cloud API delivery status error codes observed on webhooks',
    labelNames: ['code'] as const,
    registers: [registry],
  });

  const wabaQualityGauge = new Gauge({
    name: 'scheduler_waba_quality_state',
    help: 'Current WABA phone number quality state (0=GREEN, 1=YELLOW, 2=RED, -1=UNKNOWN)',
    registers: [registry],
  });
  wabaQualityGauge.set(0);

  return {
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
  };
}
