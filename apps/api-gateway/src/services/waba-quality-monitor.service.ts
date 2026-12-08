import type { AppDekKeyRing } from '@chronosend/crypto';
import {
  getUsersWithActiveAutoFallback,
  setGlobalCircuitBreaker,
} from '@chronosend/database';
import type { WhatsAppCloudApiAdapter } from '@chronosend/adapter-whatsapp-cloud-api';
import type { DbPool } from './anti-abuse.service.js';

export type QualityRating = 'GREEN' | 'YELLOW' | 'RED' | string;

export interface WabaQualityMetrics {
  onDegradingTrend?: () => void;
  onCircuitBreakerTripped?: (rating: QualityRating) => void;
}

export class WabaQualityMonitorService {
  private windows: number[] = [0, 0, 0];
  private currentRating: QualityRating = 'GREEN';
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly pool: DbPool,
    private readonly adapter: WhatsAppCloudApiAdapter,
    private readonly appDek: AppDekKeyRing,
    private readonly metrics?: WabaQualityMetrics,
  ) {}

  recordSignal(count = 1): void {
    this.windows[2] = (this.windows[2] ?? 0) + count;
    this.checkDegradingTrend();
  }

  advanceWindow(nextCount = 0): void {
    this.windows = [this.windows[1] ?? 0, this.windows[2] ?? 0, nextCount];
    this.checkDegradingTrend();
  }

  private checkDegradingTrend(): void {
    if (this.currentRating !== 'GREEN') return;
    const [w0, w1, w2] = this.windows;
    if (w0 !== undefined && w1 !== undefined && w2 !== undefined && w0 > 0) {
      const growth = (w2 - w0) / w0;
      if (w2 > w1 && w1 >= w0 && growth > 0.2) {
        this.metrics?.onDegradingTrend?.();
      }
    }
  }

  async handleQualityRatingChange(newRating: QualityRating): Promise<void> {
    this.currentRating = newRating;
    if (newRating === 'YELLOW' || newRating === 'RED') {
      await setGlobalCircuitBreaker(this.pool, true);
      this.metrics?.onCircuitBreakerTripped?.(newRating);

      const affectedUsers = await getUsersWithActiveAutoFallback(this.pool);
      for (const user of affectedUsers) {
        const enc = user.sender_phone_encrypted;
        if (!enc) continue;
        const buf = Buffer.isBuffer(enc) ? enc : Buffer.from(enc, 'base64');
        const { plaintext: e164 } = this.appDek.decryptProfileField(buf);
        await this.adapter.sendText(
          e164,
          'Service notice: Automated Bot Relay is temporarily paused due to WhatsApp quality protection. Your scheduled messages remain saved.',
        );
      }
    }
  }

  startPolling(intervalMs = 300_000): void {
    if (this.timer) return;
    this.timer = setInterval(async () => {
      try {
        const rating = await this.adapter.getPhoneNumberQualityRating();
        await this.handleQualityRatingChange(rating);
      } catch {
        // Swallow polling errors so the interval keeps running
      }
    }, intervalMs);
  }

  stopPolling(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
