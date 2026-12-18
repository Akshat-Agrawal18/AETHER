/**
 * AETHER event bus — a minimal synchronous pub/sub bus used to stream engine
 * lifecycle events to subscribers (the studio SSE endpoint, CLI progress
 * output). Handler errors are isolated: a broken subscriber can never break
 * the publisher.
 */

export type EventListener<T> = (event: T) => void;

export class EventBus<T = unknown> {
  private readonly listeners = new Set<EventListener<T>>();

  /** Subscribes; returns an unsubscribe function. */
  on(listener: EventListener<T>): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  off(listener: EventListener<T>): void {
    this.listeners.delete(listener);
  }

  emit(event: T): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error('[aether:events] subscriber error:', error);
      }
    }
  }

  listenerCount(): number {
    return this.listeners.size;
  }

  clear(): void {
    this.listeners.clear();
  }
}
