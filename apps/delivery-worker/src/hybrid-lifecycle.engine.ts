import { Pool } from 'pg';
import {
  claimDueNotifications,
  claimDueDispatchCards,
  claimDueEscalations,
  expireUnconfirmedPersonalOnly,
  listCasEligibleFallbackCandidates,
  claimBotRelayCasLease,
  completeBotRelayAndShred,
  recordBotRelayFailure,
  fastForwardOverdueRecurringSchedules,
  isGlobalCircuitBreakerActive,
  LeaseReaperFallbackLoop
} from '@chronosend/database';
import {
  KmsEnvelopeService,
  AppDekKeyRing,
  OpenedByteaEnvelope,
  zeroizeBuffer
} from '@chronosend/crypto';
import {
  WhatsAppCloudApiAdapter,
  MetaApiError,
  buildHybridNotifyAliceTemplate,
  buildHybridDispatchCardTemplate,
  buildHybridEscalationTemplate,
  buildScheduledRelayTemplate
} from '@chronosend/adapter-whatsapp-cloud-api';
import { adapterRegistry } from '@chronosend/adapter-registry';
import { Logger } from '@chronosend/logger';
import type { WorkerMetrics } from './metrics.js';

export interface HybridLifecycleEngineDeps {
  pool: Pool;
  adapter: Pick<WhatsAppCloudApiAdapter, 'sendTemplate'>;
  kmsEnvelope: KmsEnvelopeService;
  appDek: AppDekKeyRing;
  workerId: string;
  batchSize?: number;
  logger?: Logger;
  metrics?: WorkerMetrics;
  onZeroize?: (env: OpenedByteaEnvelope) => void;
  enableLeaseReaperFallback?: boolean;
  leaseReaperIntervalMs?: number;
}

export interface FallbackOrExpiryResult {
  expired: number;
  dispatched: number;
  failed: number;
  circuitBreakerHalted: boolean;
}

export interface EngineTickResult {
  notified: number;
  dispatchedCards: number;
  escalated: number;
  fallback: FallbackOrExpiryResult;
}

function formatClockTime(date: Date | string, timeZone: string): string {
  const d = date instanceof Date ? date : new Date(date);
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || 'UTC',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    }).format(d);
  } catch {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    }).format(d);
  }
}

function extractFirstName(fullName: string): string {
  const trimmed = fullName.trim();
  if (!trimmed) return 'Someone';
  return trimmed.split(/\s+/)[0] || trimmed;
}

export class HybridLifecycleEngine {
  private readonly pool: Pool;
  private readonly adapter: Pick<WhatsAppCloudApiAdapter, 'sendTemplate'>;
  private readonly kmsEnvelope: KmsEnvelopeService;
  private readonly appDek: AppDekKeyRing;
  private readonly workerId: string;
  private readonly batchSize: number;
  private readonly logger: Logger;
  private readonly metrics?: WorkerMetrics;
  private readonly onZeroize?: (env: OpenedByteaEnvelope) => void;
  private readonly enableLeaseReaperFallback: boolean;
  private readonly leaseReaperIntervalMs: number;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;
  private reaperLoop: LeaseReaperFallbackLoop | null = null;

  constructor(deps: HybridLifecycleEngineDeps) {
    this.pool = deps.pool;
    this.adapter = deps.adapter;
    this.kmsEnvelope = deps.kmsEnvelope;
    this.appDek = deps.appDek;
    this.workerId = deps.workerId;
    this.batchSize = deps.batchSize ?? 25;
    this.logger = deps.logger ?? new Logger('HybridLifecycleEngine');
    this.metrics = deps.metrics;
    this.onZeroize = deps.onZeroize;
    this.enableLeaseReaperFallback = deps.enableLeaseReaperFallback ?? false;
    this.leaseReaperIntervalMs = deps.leaseReaperIntervalMs ?? 10_000;
  }

  private zeroizeEnvelopes(envelopes: Array<OpenedByteaEnvelope | null | undefined>): void {
    for (const env of envelopes) {
      if (env) {
        const buf = Buffer.from(env.plaintext, 'utf8');
        zeroizeBuffer(buf);
        this.onZeroize?.(env);
      }
    }
  }

  /**
   * Stage 2 (T-10m): Claim due notifications and send `hybrid_notify_alice_v1` to sender.
   */
  public async processDueNotifications(batchSize = this.batchSize): Promise<number> {
    const rows = await claimDueNotifications(this.pool, batchSize);
    let sent = 0;

    for (const row of rows) {
      let senderPhoneEnv: OpenedByteaEnvelope | null = null;
      let recipientNameEnv: OpenedByteaEnvelope | null = null;
      let bodyEnv: OpenedByteaEnvelope | null = null;

      try {
        senderPhoneEnv = this.appDek.decryptProfileField(row.sender_phone_encrypted);
        recipientNameEnv = this.appDek.decryptProfileField(row.recipient_name_encrypted);
        bodyEnv = await this.kmsEnvelope.decryptMessage(
          row.message_content_encrypted,
          row.dek_encrypted,
          row.kms_key_id
        );

        const senderPhone = senderPhoneEnv.plaintext;
        const recipientName = recipientNameEnv.plaintext;
        const messageText = bodyEnv.plaintext;
        const clockTime = formatClockTime(row.scheduled_at, row.sender_timezone);

        const template = buildHybridNotifyAliceTemplate({
          recipient: recipientName,
          messageText,
          clockTime,
          jobId: row.id
        });

        await this.adapter.sendTemplate(senderPhone, template, `${row.idempotency_key}:notify`);
        sent++;
      } catch (err) {
        this.logger.error(`Stage 2 notification failed for message ${row.id}`, err as Error);
      } finally {
        this.zeroizeEnvelopes([senderPhoneEnv, recipientNameEnv, bodyEnv]);
      }
    }

    return sent;
  }

  /**
   * Stage 3 (T0): Claim due dispatch cards and send `hybrid_dispatch_card_v1` to sender.
   */
  public async processDueDispatchCards(batchSize = this.batchSize): Promise<number> {
    const rows = await claimDueDispatchCards(this.pool, batchSize);
    let sent = 0;

    for (const row of rows) {
      let senderPhoneEnv: OpenedByteaEnvelope | null = null;
      let recipientPhoneEnv: OpenedByteaEnvelope | null = null;
      let recipientNameEnv: OpenedByteaEnvelope | null = null;
      let bodyEnv: OpenedByteaEnvelope | null = null;

      try {
        senderPhoneEnv = this.appDek.decryptProfileField(row.sender_phone_encrypted);
        recipientPhoneEnv = this.appDek.decryptProfileField(row.recipient_phone_encrypted);
        recipientNameEnv = this.appDek.decryptProfileField(row.recipient_name_encrypted);
        bodyEnv = await this.kmsEnvelope.decryptMessage(
          row.message_content_encrypted,
          row.dek_encrypted,
          row.kms_key_id
        );

        const senderPhone = senderPhoneEnv.plaintext;
        const recipientPhone = recipientPhoneEnv.plaintext;
        const recipientName = recipientNameEnv.plaintext;
        const plaintext = bodyEnv.plaintext;
        const clockTime = formatClockTime(row.scheduled_at, row.sender_timezone);

        const template = buildHybridDispatchCardTemplate({
          recipient: recipientName,
          clockTime,
          recipientE164: recipientPhone,
          plaintext,
          jobId: row.id
        });

        await this.adapter.sendTemplate(senderPhone, template, `${row.idempotency_key}:dispatch`);
        const scheduledMs =
          row.scheduled_at instanceof Date
            ? row.scheduled_at.getTime()
            : new Date(row.scheduled_at).getTime();
        if (Number.isFinite(scheduledMs)) {
          this.metrics?.t0DispatchLatencyHistogram.observe(
            Math.max(0, (Date.now() - scheduledMs) / 1000)
          );
        }
        sent++;
      } catch (err) {
        this.logger.error(`Stage 3 dispatch card failed for message ${row.id}`, err as Error);
      } finally {
        this.zeroizeEnvelopes([senderPhoneEnv, recipientPhoneEnv, recipientNameEnv, bodyEnv]);
      }
    }

    return sent;
  }

  /**
   * Stage 4 (T+3m): Claim due escalations (single-send guard) and send `hybrid_escalation_v1` to sender.
   */
  public async processDueEscalations(batchSize = this.batchSize): Promise<number> {
    const rows = await claimDueEscalations(this.pool, batchSize);
    let sent = 0;

    for (const row of rows) {
      let senderPhoneEnv: OpenedByteaEnvelope | null = null;
      let recipientPhoneEnv: OpenedByteaEnvelope | null = null;
      let recipientNameEnv: OpenedByteaEnvelope | null = null;
      let bodyEnv: OpenedByteaEnvelope | null = null;

      try {
        senderPhoneEnv = this.appDek.decryptProfileField(row.sender_phone_encrypted);
        recipientPhoneEnv = this.appDek.decryptProfileField(row.recipient_phone_encrypted);
        recipientNameEnv = this.appDek.decryptProfileField(row.recipient_name_encrypted);
        bodyEnv = await this.kmsEnvelope.decryptMessage(
          row.message_content_encrypted,
          row.dek_encrypted,
          row.kms_key_id
        );

        const senderPhone = senderPhoneEnv.plaintext;
        const recipientPhone = recipientPhoneEnv.plaintext;
        const recipientName = recipientNameEnv.plaintext;
        const plaintext = bodyEnv.plaintext;
        const clockTime = formatClockTime(row.scheduled_at, row.sender_timezone);

        const template = buildHybridEscalationTemplate({
          recipient: recipientName,
          clockTime,
          recipientE164: recipientPhone,
          plaintext,
          jobId: row.id
        });

        await this.adapter.sendTemplate(senderPhone, template, `${row.idempotency_key}:escalate`);
        sent++;
      } catch (err) {
        this.logger.error(`Stage 4 escalation failed for message ${row.id}`, err as Error);
      } finally {
        this.zeroizeEnvelopes([senderPhoneEnv, recipientPhoneEnv, recipientNameEnv, bodyEnv]);
      }
    }

    return sent;
  }

  /**
   * Stage 5 (T+10m): Expire Personal-Only jobs, check Circuit Breaker, and execute CAS-leased Bot Relay + Crypto-Shredding.
   */
  public async processDueFallbackOrExpiry(batchSize = this.batchSize): Promise<FallbackOrExpiryResult> {
    const expiredRows = await expireUnconfirmedPersonalOnly(this.pool, batchSize);
    const expired = expiredRows.length;

    const circuitBreakerActive = await isGlobalCircuitBreakerActive(this.pool);
    if (circuitBreakerActive) {
      this.logger.warn('Global circuit breaker active; halting Bot Relay fallback dispatch');
      return {
        expired,
        dispatched: 0,
        failed: 0,
        circuitBreakerHalted: true
      };
    }

    const candidates = await listCasEligibleFallbackCandidates(this.pool, batchSize);
    let dispatched = 0;
    let failed = 0;

    for (const candidate of candidates) {
      const claimed = await claimBotRelayCasLease(this.pool, {
        messageId: candidate.id,
        expectedVersion: candidate.version,
        workerId: this.workerId
      });

      if (!claimed) {
        let conflictReason = 'cas_version_conflict';
        if (typeof this.pool?.query === 'function') {
          try {
            const check = await this.pool.query<{
              status: string;
              personal_send_confirmed_at: Date | null;
            }>(
              'SELECT status, personal_send_confirmed_at FROM scheduled_messages WHERE id = $1',
              [candidate.id]
            );
            const current = check.rows[0];
            if (
              current &&
              (current.personal_send_confirmed_at !== null ||
                current.status === 'SENT_VIA_PERSONAL')
            ) {
              conflictReason = 'already_confirmed_personal';
            }
          } catch {
            // Keep default conflict reason if lookup fails
          }
        }
        this.metrics?.idempotencyConflictsCounter.inc({ reason: conflictReason });
        continue;
      }

      this.metrics?.leaseClaimsCounter.inc();

      let senderNameEnv: OpenedByteaEnvelope | null = null;
      let senderPhoneEnv: OpenedByteaEnvelope | null = null;
      let recipientPhoneEnv: OpenedByteaEnvelope | null = null;
      let bodyEnv: OpenedByteaEnvelope | null = null;

      try {
        senderNameEnv = this.appDek.decryptProfileField(claimed.sender_name_encrypted);
        senderPhoneEnv = this.appDek.decryptProfileField(claimed.sender_phone_encrypted);
        recipientPhoneEnv = this.appDek.decryptProfileField(claimed.recipient_phone_encrypted);
        bodyEnv = await this.kmsEnvelope.decryptMessage(
          claimed.message_content_encrypted,
          claimed.dek_encrypted,
          claimed.kms_key_id
        );

        const senderName = senderNameEnv.plaintext;
        const senderPhone = senderPhoneEnv.plaintext;
        const recipientPhone = recipientPhoneEnv.plaintext;
        const messageBody = bodyEnv.plaintext;
        const senderFirstName = extractFirstName(senderName);

        let dispatchedExternalId: string;
        if (claimed.channel_id && claimed.channel_id !== 'whatsapp-cloud-api') {
          const channelAdapter = adapterRegistry.get(claimed.channel_id);
          const channelReceipt = await channelAdapter.sendMessage({
            id: claimed.id,
            userId: claimed.user_id,
            channelAccountId: claimed.platform_session_id ?? claimed.user_id,
            channelId: claimed.channel_id as Parameters<typeof adapterRegistry.get>[0],
            recipientId: recipientPhone,
            payload: { text: messageBody },
            scheduledFor: claimed.scheduled_at,
            timezone: claimed.sender_timezone,
            idempotencyKey: claimed.idempotency_key,
            retryCount: claimed.retry_count,
            status: claimed.status,
            dispatchMode: claimed.dispatch_mode,
            autoFallback: claimed.auto_fallback,
            version: claimed.version,
          });
          dispatchedExternalId = channelReceipt.externalMessageId ?? `${claimed.channel_id}:${claimed.id}`;
        } else {
          const template = buildScheduledRelayTemplate({
            senderName,
            senderE164: senderPhone,
            plaintext: messageBody,
            senderFirstName,
            jobId: claimed.id
          });

          const receipt = await this.adapter.sendTemplate(
            recipientPhone,
            template,
            claimed.idempotency_key
          );
          dispatchedExternalId = receipt.wamid;
        }

        const completed = await completeBotRelayAndShred(this.pool, {
          messageId: claimed.id,
          workerId: this.workerId,
          metaMessageId: dispatchedExternalId
        });

        if (completed) {
          this.metrics?.botFallbackDispatchedCounter.inc();
        }
        dispatched++;
      } catch (err) {
        failed++;
        const isMetaErr = err instanceof MetaApiError;
        const errorCode = isMetaErr
          ? String(err.code || err.status)
          : 'BOT_RELAY_ERROR';
        if (isMetaErr) {
          this.metrics?.metaErrorsCounter.inc({ code: errorCode });
        }
        const errorMessage = err instanceof Error ? err.message : String(err);
        const fbtraceId = isMetaErr ? err.fbtraceId : undefined;
        const permanent = isMetaErr ? err.status >= 400 && err.status < 500 && err.status !== 429 : false;
        const retryAfterSeconds = isMetaErr
          ? err.status === 429
            ? (err.retryAfterSeconds ?? 60)
            : err.retryAfterSeconds
          : undefined;

        await recordBotRelayFailure(this.pool, {
          messageId: claimed.id,
          workerId: this.workerId,
          errorCode,
          errorMessage,
          fbtraceId,
          permanent,
          retryAfterSeconds
        });
      } finally {
        this.zeroizeEnvelopes([senderNameEnv, senderPhoneEnv, recipientPhoneEnv, bodyEnv]);
      }
    }

    return {
      expired,
      dispatched,
      failed,
      circuitBreakerHalted: false
    };
  }

  /**
   * Startup and periodic reboot fast-forward sweep for overdue recurring schedules (`FR-REC-04`).
   */
  public async processOverdueRecurringSchedules(batchSize = this.batchSize): Promise<number> {
    if (typeof this.pool?.connect !== 'function') {
      return 0;
    }
    try {
      const res = await fastForwardOverdueRecurringSchedules(this.pool, batchSize);
      if (res.misfiredCount > 0) {
        this.metrics?.misfiredRecurrencesCounter.inc(res.misfiredCount);
        this.logger.warn(
          `Fast-forwarded ${res.fastForwardedCount} overdue recurring series (${res.misfiredCount} MISFIRED, ${res.completedCount} completed)`
        );
      }
      return res.fastForwardedCount;
    } catch (err) {
      this.logger.error('Overdue recurring schedule fast-forward sweep failed', err as Error);
      return 0;
    }
  }

  public async tick(): Promise<EngineTickResult> {
    await this.processOverdueRecurringSchedules();
    const notified = await this.processDueNotifications();
    const dispatchedCards = await this.processDueDispatchCards();
    const escalated = await this.processDueEscalations();
    const fallback = await this.processDueFallbackOrExpiry();

    return {
      notified,
      dispatchedCards,
      escalated,
      fallback
    };
  }

  public start(pollIntervalMs = 2000): void {
    if (this.running) return;
    this.running = true;

    // Immediate startup reboot fast-forward sweep (FR-REC-04)
    void this.processOverdueRecurringSchedules();

    if (this.enableLeaseReaperFallback && !this.reaperLoop) {
      this.reaperLoop = new LeaseReaperFallbackLoop(
        this.pool,
        this.leaseReaperIntervalMs,
        (err: unknown) => {
          this.logger.error('Advisory-lock fallback lease reaper tick failed', err as Error);
        },
        (reapedCount: number) => {
          this.metrics?.leaseReclaimedCounter.inc(reapedCount);
        }
      );
      this.reaperLoop.start();
    }

    this.timer = setInterval(() => {
      if (this.ticking) return;
      this.ticking = true;
      this.tick()
        .catch((err) => {
          this.logger.error('HybridLifecycleEngine tick failed', err as Error);
        })
        .finally(() => {
          this.ticking = false;
        });
    }, pollIntervalMs);
  }

  public stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.reaperLoop) {
      this.reaperLoop.stop();
      this.reaperLoop = null;
    }
  }
}
