import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { describe, it, expect } from 'vitest';
import {
  Logger,
  REDACTED_PHONE_TOKEN,
  REDACTED_TOKEN,
  childLogger,
  createPinoLogger,
  logAudit,
  scrubE164
} from '../src/index.js';

const vectorsPath = path.resolve(
  process.cwd().endsWith('logger') ? '../..' : '.',
  'tests/datasets/security_privacy_and_optout_vectors.json'
);
const vectors = JSON.parse(fs.readFileSync(vectorsPath, 'utf8'));

function createMemorySink(): { sink: Writable; lines: string[] } {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString('utf8'));
      cb();
    }
  });
  return { sink, lines };
}

describe('@chronosend/logger — EP13-T2 Pino Wildcard Redaction & E.164 Stream Scrubber', () => {
  it('redacts all nested PII keys and scrubs inline E.164 numbers from canonical v4.4 vector payload', () => {
    const { sink, lines } = createMemorySink();
    const pinoLog = createPinoLogger({
      service: 'api-gateway',
      traceId: 'trace-m1-001',
      destination: sink
    });

    pinoLog.info(vectors.pino_redaction_vectors.sample_log_payload, 'Dispatched schedule');

    expect(lines).toHaveLength(1);
    const rawLine = lines[0];

    for (const forbidden of vectors.pino_redaction_vectors.forbidden_plaintext_tokens) {
      expect(rawLine).not.toContain(forbidden);
    }

    const parsed = JSON.parse(rawLine);
    expect(parsed.service).toBe('api-gateway');
    expect(parsed.trace_id).toBe('trace-m1-001');
    expect(parsed.level).toBe('info');
    expect(parsed.jobId).toBe('job-uuid-001');
    expect(parsed.message_body).toBe(REDACTED_TOKEN);
    expect(parsed.raw_text).toBe(REDACTED_TOKEN);
    expect(parsed.wa_me_link).toBe(REDACTED_TOKEN);
    expect(parsed.sender_name).toBe(REDACTED_TOKEN);
    expect(parsed.recipient_name).toBe(REDACTED_TOKEN);
    expect(parsed.dek).toBe(REDACTED_TOKEN);
    expect(parsed.plaintext).toBe(REDACTED_TOKEN);
    expect(parsed.user.phone).toBe(REDACTED_TOKEN);
    expect(parsed.user.waId).toBe(REDACTED_TOKEN);
    expect(parsed.nested.wa_me_link).toBe(REDACTED_TOKEN);
    expect(parsed.freeform_note).toContain(REDACTED_PHONE_TOKEN);
  });

  it('scrubs raw E.164 phone numbers inside error messages, stack traces, and deep nested objects', () => {
    const { sink, lines } = createMemorySink();
    const appLogger = new Logger('DeliveryWorker', { destination: sink });

    const err = new Error('Meta API rejected dispatch for +919876543210');
    appLogger.error('Dispatch failure for +14155550199', err, {
      deep: { level2: { level3: { wa_me_link: 'https://wa.me/919123456789?text=Leak', dek: 'secret-dek' } } }
    });

    expect(lines).toHaveLength(1);
    const raw = lines[0];
    expect(raw).not.toContain('+919876543210');
    expect(raw).not.toContain('+14155550199');
    expect(raw).not.toContain('https://wa.me/919123456789?text=Leak');
    expect(raw).not.toContain('secret-dek');
    expect(raw).toContain(REDACTED_PHONE_TOKEN);
    expect(raw).toContain(REDACTED_TOKEN);
  });

  it('supports childLogger and logAudit structured helpers', () => {
    const { sink, lines } = createMemorySink();
    const root = createPinoLogger({ service: 'chronosend-core', destination: sink });
    const child = childLogger({ trace_id: 'tr-999', jobId: 'job-42' }, root);

    logAudit('CONSENT_OPT_OUT', { recipientId: '+919876543210', tier: 'GLOBAL' }, child);

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]);
    expect(parsed.audit).toBe(true);
    expect(parsed.audit_event).toBe('CONSENT_OPT_OUT');
    expect(parsed.trace_id).toBe('tr-999');
    expect(parsed.jobId).toBe('job-42');
    expect(parsed.recipientId).toBe(REDACTED_TOKEN);
    expect(scrubE164('Call +447700900123 now')).toBe('Call +[REDACTED_PHONE] now');
  });
});
