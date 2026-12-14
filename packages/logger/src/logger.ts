import { Writable } from 'node:stream';
import pino, { DestinationStream, Logger as PinoInstance, LoggerOptions } from 'pino';

/**
 * Zero-Trust Pino Logger with Compiled Wildcard Redaction & Active E.164 Stream Scrubber
 * (Model C v4.4 HYBRID — EPIC-13 / FR-SEC-05 / EP13-T2 / BR-05).
 */

export const REDACTED_TOKEN = '[REDACTED]';
export const REDACTED_PHONE_TOKEN = '+[REDACTED_PHONE]';

/**
 * Compiled Pino fast-redact paths covering top-level and nested PII/key fields.
 * Combined with the stream-level deep scrubber to guarantee zero leaks at arbitrary nesting depths.
 */
export const PINO_REDACT_PATHS: string[] = [
  'text',
  'payload',
  'message_body',
  'raw_text',
  'wa_me_link',
  'sender_name',
  'recipient_name',
  'dek',
  'plaintext',
  'password',
  'secret',
  'token',
  'auth',
  'credentials',
  'phone',
  'phoneNumber',
  'waId',
  'recipientId',
  'to',
  'jid',
  '*.text',
  '*.payload',
  '*.message_body',
  '*.raw_text',
  '*.wa_me_link',
  '*.sender_name',
  '*.recipient_name',
  '*.dek',
  '*.plaintext',
  '*.password',
  '*.secret',
  '*.token',
  '*.auth',
  '*.credentials',
  '*.phone',
  '*.phoneNumber',
  '*.waId',
  '*.recipientId',
  '*.to',
  '*.jid',
  '*.*.wa_me_link',
  '*.*.message_body',
  '*.*.dek',
  '*.*.phone',
  '*.*.phoneNumber',
  '*.*.waId',
  '*.*.recipientId',
  '*.*.to',
  '*.*.jid'
];

const FORBIDDEN_KEYS_LOWER = new Set([
  'text',
  'payload',
  'message_body',
  'raw_text',
  'wa_me_link',
  'sender_name',
  'recipient_name',
  'dek',
  'plaintext',
  'password',
  'secret',
  'token',
  'auth',
  'credentials',
  'phone',
  'phonenumber',
  'waid',
  'recipientid',
  'to',
  'jid'
]);

/**
 * International E.164 phone number regex (with leading '+' and 7-15 digits).
 * Anchored so timestamps, UUIDs, and short numeric IDs are not mangled.
 */
const E164_INLINE_REGEX = /\+[1-9]\d{6,14}\b/g;

export interface LogContext {
  correlationId?: string;
  trace_id?: string;
  jobId?: string;
  channelId?: string;
  userId?: string;
  [key: string]: unknown;
}

export interface CreatePinoLoggerOptions {
  service?: string;
  level?: string;
  traceId?: string;
  destination?: Writable;
  pinoOptions?: LoggerOptions;
}

/**
 * Replaces all international E.164 phone numbers in an arbitrary string with `+[REDACTED_PHONE]`.
 */
export function scrubE164(input: string): string {
  return input.replace(E164_INLINE_REGEX, REDACTED_PHONE_TOKEN);
}

/**
 * Recursively scrubs deeply nested forbidden PII keys and inline E.164 phone numbers
 * in parsed JSON log records (belt-and-suspenders companion to Pino's compiled fast-redact).
 */
export function scrubLogValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return scrubE164(value);
  }
  if (Array.isArray(value)) {
    return value.map(scrubLogValue);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = FORBIDDEN_KEYS_LOWER.has(k.toLowerCase()) ? REDACTED_TOKEN : scrubLogValue(v);
    }
    return out;
  }
  return value;
}

/**
 * Stream-level transform/writable sink that scrubs every serialized Pino JSON line
 * for inline E.164 numbers (including inside error stacks) and arbitrarily nested PII keys
 * before forwarding to `target` (defaults to `process.stdout`).
 */
export function createPiiScrubbingStream(target: Writable = process.stdout): DestinationStream {
  return {
    write(chunk: string): void {
      const trimmed = chunk.trim();
      if (!trimmed) return;

      let outputLine: string;
      try {
        const parsed = JSON.parse(trimmed);
        const scrubbed = scrubLogValue(parsed);
        outputLine = `${JSON.stringify(scrubbed)}\n`;
      } catch {
        outputLine = `${scrubE164(trimmed)}\n`;
      }

      target.write(outputLine);
    }
  };
}

/**
 * Creates a production Pino logger configured with:
 * - Standard structured metadata (`timestamp`, `level`, `pid`, `hostname`, `service`, `trace_id`)
 * - Compiled Pino `redact.paths` censoring to `[REDACTED]`
 * - Active E.164 + deep PII stream scrubber
 */
export function createPinoLogger(options: CreatePinoLoggerOptions = {}): PinoInstance {
  const service = options.service ?? process.env.SERVICE_NAME ?? 'chronosend';
  const level = options.level ?? process.env.LOG_LEVEL ?? 'info';
  const destination = createPiiScrubbingStream(options.destination ?? process.stdout);

  const base: Record<string, unknown> = {
    service,
    ...(options.traceId ? { trace_id: options.traceId } : {})
  };

  return pino(
    {
      level,
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        level(label) {
          return { level: label };
        }
      },
      base: {
        pid: process.pid,
        hostname: process.env.HOSTNAME ?? undefined,
        ...base
      },
      redact: {
        paths: PINO_REDACT_PATHS,
        censor: REDACTED_TOKEN
      },
      ...options.pinoOptions
    },
    destination
  );
}

const rootPino = createPinoLogger({ service: 'chronosend' });

/**
 * Creates a child Pino logger bound to additional contextual fields (e.g., `trace_id`, `service`, `jobId`).
 */
export function childLogger(
  bindings: Record<string, unknown>,
  parent: PinoInstance = rootPino
): PinoInstance {
  return parent.child(bindings);
}

function sanitizeLogMessage(msg: string): string {
  return String(msg).replace(/[\r\n]/g, ' ');
}

/**
 * Emits a structured security/compliance audit log entry.
 */
export function logAudit(
  event: string,
  meta: LogContext = {},
  instance: PinoInstance = rootPino
): void {
  const safeEvent = sanitizeLogMessage(event);
  instance.info({ audit: true, audit_event: safeEvent, ...meta }, `audit:${safeEvent}`);
}

/**
 * Backwards-compatible Logger class wrapping the zero-trust Pino engine.
 * Preserves existing constructor and method signatures across `api-gateway` and `delivery-worker`.
 */
export class Logger {
  private readonly pinoLogger: PinoInstance;

  constructor(
    private readonly context: string = 'App',
    options: Omit<CreatePinoLoggerOptions, 'service'> = {}
  ) {
    this.pinoLogger = createPinoLogger({
      service: context,
      ...options
    });
  }

  public child(bindings: LogContext): PinoInstance {
    return this.pinoLogger.child(bindings);
  }

  public info(msg: string, meta?: LogContext): void {
    const safeMsg = sanitizeLogMessage(msg);
    if (meta) {
      this.pinoLogger.info(meta, safeMsg);
    } else {
      this.pinoLogger.info(safeMsg);
    }
  }

  public warn(msg: string, meta?: LogContext): void {
    const safeMsg = sanitizeLogMessage(msg);
    if (meta) {
      this.pinoLogger.warn(meta, safeMsg);
    } else {
      this.pinoLogger.warn(safeMsg);
    }
  }

  public error(msg: string, error?: unknown, meta?: LogContext): void {
    const safeMsg = sanitizeLogMessage(msg);
    const errPayload =
      error instanceof Error
        ? { message: scrubE164(error.message), stack: error.stack ? scrubE164(error.stack) : undefined }
        : error;

    this.pinoLogger.error({ ...(meta ?? {}), error: errPayload }, safeMsg);
  }

  public debug(msg: string, meta?: LogContext): void {
    const safeMsg = sanitizeLogMessage(msg);
    if (meta) {
      this.pinoLogger.debug(meta, safeMsg);
    } else {
      this.pinoLogger.debug(safeMsg);
    }
  }

  public audit(event: string, meta?: LogContext): void {
    logAudit(event, meta, this.pinoLogger);
  }
}

export const logger = new Logger('Global');
