import { EventEmitter } from 'node:events';

export interface PortalEventPayload {
  type: string;
  data: Record<string, unknown>;
  timestamp?: string;
}

/**
 * In-process SSE event bus scoped strictly by authenticated `userId`.
 */
export class PortalEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  emitUserEvent(userId: string, event: PortalEventPayload): void {
    const normalized: Required<PortalEventPayload> = {
      type: event.type,
      data: event.data,
      timestamp: event.timestamp ?? new Date().toISOString(),
    };
    this.emitter.emit(`user:${userId}`, normalized);
  }

  subscribe(
    userId: string,
    listener: (event: Required<PortalEventPayload>) => void,
  ): () => void {
    const channel = `user:${userId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }
}

export const portalEventBus = new PortalEventBus();
