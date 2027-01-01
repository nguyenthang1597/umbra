import type Redis from "ioredis";

import { parseStreamEntry, type StreamEvent } from "@libs/storage";

export interface LogMultiplexerOptions {
  /** Blocking window for the single shared XREAD BLOCK loop (default 500ms). */
  blockMs?: number;
  /** Factory for the single dedicated blocking Redis client (called lazily). */
  createBlockingClient: () => Redis;
  /** Called on transient blocking-loop Redis errors before retrying. */
  onError?: (error: unknown) => void;
  /** Existing shared non-blocking Redis client for tail lookup and catch-up. */
  redis: Redis;
  /** Retry backoff after a blocking-loop error (default 250ms). */
  retryDelayMs?: number;
}

export interface SubscribeOptions {
  lastEventId?: string;
  onError?: (error: unknown) => void;
  onEvent: (event: StreamEvent) => void;
}

interface Subscriber {
  buffered: StreamEvent[] | null;
  lastDeliveredId: string;
  onError?: (error: unknown) => void;
  onEvent: (event: StreamEvent) => void;
  unsubscribed: boolean;
}

interface StreamChannel {
  cursor: string | null;
  initPromise: Promise<void>;
  subscribers: Set<Subscriber>;
}

type RawStreamBatch = [string, [string, string[]][]][];

const CATCHUP_BATCH_SIZE = 200;
const LIVE_BATCH_SIZE = 100;
const DEFAULT_BLOCK_MS = 500;
const DEFAULT_RETRY_DELAY_MS = 250;

const parseStreamIdParts = (id: string): [bigint, bigint] | null => {
  const dash = id.indexOf("-");
  if (dash <= 0 || dash === id.length - 1) {
    return null;
  }
  try {
    return [BigInt(id.slice(0, dash)), BigInt(id.slice(dash + 1))];
  } catch {
    return null;
  }
};

/** Compares two Redis Stream IDs (`<ms>-<seq>`). Returns -1, 0, or 1. */
export const compareStreamIds = (a: string, b: string): number => {
  if (a === b) {
    return 0;
  }
  const pa = parseStreamIdParts(a);
  const pb = parseStreamIdParts(b);
  if (!pa || !pb) {
    return a < b ? -1 : 1;
  }
  if (pa[0] !== pb[0]) {
    return pa[0] < pb[0] ? -1 : 1;
  }
  if (pa[1] !== pb[1]) {
    return pa[1] < pb[1] ? -1 : 1;
  }
  return 0;
};

const deliverIfNew = (
  subscriber: Subscriber,
  event: StreamEvent,
  unsubscribe: () => void,
): boolean => {
  if (subscriber.unsubscribed) {
    return true;
  }
  if (compareStreamIds(event.id, subscriber.lastDeliveredId) <= 0) {
    return false;
  }
  subscriber.lastDeliveredId = event.id;
  subscriber.onEvent(event);
  if (event.done) {
    unsubscribe();
    return true;
  }
  return subscriber.unsubscribed;
};

/**
 * Multiplexes all active SSE job-log viewers in this server process onto a
 * single lazy blocking Redis `XREAD BLOCK` connection, using the shared
 * non-blocking Redis client for initial `Last-Event-ID` catch-up.
 */
export class LogStreamMultiplexer {
  private readonly blockMs: number;
  private readonly channels = new Map<string, StreamChannel>();
  private readonly createBlockingClient: LogMultiplexerOptions["createBlockingClient"];
  private readonly onError?: (error: unknown) => void;
  private readonly redis: Redis;
  private readonly retryDelayMs: number;

  private blockingClient: Redis | null = null;
  private blockingConnectionsCreated = 0;
  private closed = false;
  private loopRunning = false;

  public constructor(options: LogMultiplexerOptions) {
    this.redis = options.redis;
    this.createBlockingClient = options.createBlockingClient;
    this.blockMs = options.blockMs ?? DEFAULT_BLOCK_MS;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.onError = options.onError;
  }

  public get stats() {
    let activeSubscribers = 0;
    for (const channel of this.channels.values()) {
      activeSubscribers += channel.subscribers.size;
    }
    return {
      activeChannels: this.channels.size,
      activeSubscribers,
      blockingConnectionsCreated: this.blockingConnectionsCreated,
      hasBlockingClient: this.blockingClient !== null,
    };
  }

  /**
   * Subscribes a viewer to `streamKey`, replaying any entries after
   * `lastEventId` via the shared non-blocking client before seamlessly switching
   * to the shared live broadcaster without gaps or duplicates.
   */
  public subscribe(streamKey: string, options: SubscribeOptions): () => void {
    const startCursor =
      options.lastEventId && !options.lastEventId.startsWith("archive:")
        ? options.lastEventId
        : "0-0";

    const subscriber: Subscriber = {
      buffered: [],
      lastDeliveredId: startCursor,
      onError: options.onError,
      onEvent: options.onEvent,
      unsubscribed: false,
    };

    const channel = this.getOrCreateChannel(streamKey);
    channel.subscribers.add(subscriber);

    const unsubscribe = () => {
      if (subscriber.unsubscribed) {
        return;
      }
      subscriber.unsubscribed = true;
      subscriber.buffered = null;
      channel.subscribers.delete(subscriber);
      if (channel.subscribers.size === 0 && this.channels.get(streamKey) === channel) {
        this.channels.delete(streamKey);
      }
    };

    this.bootstrapSubscriber(streamKey, channel, subscriber, unsubscribe).catch(
      (error) => {
        if (!subscriber.unsubscribed) {
          unsubscribe();
          subscriber.onError?.(error);
        }
      },
    );

    return unsubscribe;
  }

  /** Tears down all active channels and closes the dedicated blocking client. */
  public close() {
    this.closed = true;
    for (const channel of this.channels.values()) {
      for (const sub of channel.subscribers) {
        sub.unsubscribed = true;
        sub.buffered = null;
      }
      channel.subscribers.clear();
    }
    this.channels.clear();
    this.releaseBlockingClient();
  }

  private getOrCreateChannel(streamKey: string): StreamChannel {
    const existing = this.channels.get(streamKey);
    if (existing) {
      return existing;
    }

    const channel: StreamChannel = {
      cursor: null,
      initPromise: Promise.resolve(),
      subscribers: new Set(),
    };
    channel.initPromise = this.initializeChannelCursor(streamKey, channel);
    this.channels.set(streamKey, channel);
    return channel;
  }

  private async initializeChannelCursor(
    streamKey: string,
    channel: StreamChannel,
  ) {
    const latest = (await this.redis.xrevrange(
      streamKey,
      "+",
      "-",
      "COUNT",
      1,
    )) as [string, string[]][] | null;
    const tailId = latest?.[0]?.[0] ?? "0-0";
    channel.cursor = tailId;
  }

  private async bootstrapSubscriber(
    streamKey: string,
    channel: StreamChannel,
    subscriber: Subscriber,
    unsubscribe: () => void,
  ) {
    await channel.initPromise;
    if (subscriber.unsubscribed || this.closed) {
      return;
    }

    // Catch up from the viewer's Last-Event-ID using the shared non-blocking client.
    let cursor = subscriber.lastDeliveredId;
    while (!subscriber.unsubscribed && !this.closed) {
      const raw = (await this.redis.xread(
        "COUNT",
        CATCHUP_BATCH_SIZE,
        "STREAMS",
        streamKey,
        cursor,
      )) as RawStreamBatch | null;
      const entries = raw?.[0]?.[1] ?? [];
      if (entries.length === 0) {
        break;
      }
      for (const [id, fields] of entries) {
        cursor = id;
        const event = parseStreamEntry(id, fields);
        if (deliverIfNew(subscriber, event, unsubscribe)) {
          return;
        }
      }
      if (entries.length < CATCHUP_BATCH_SIZE) {
        break;
      }
    }

    if (subscriber.unsubscribed || this.closed) {
      return;
    }

    // Drain any live events buffered while catch-up ran, deduplicating overlap.
    const pending = subscriber.buffered ?? [];
    subscriber.buffered = null;
    for (const event of pending) {
      if (deliverIfNew(subscriber, event, unsubscribe)) {
        return;
      }
    }

    if (!subscriber.unsubscribed && !this.closed) {
      this.ensureLoopRunning();
    }
  }

  private ensureLoopRunning() {
    if (this.loopRunning || this.closed) {
      return;
    }
    this.loopRunning = true;
    this.runBlockingLoop().catch((error) => {
      this.onError?.(error);
    });
  }

  private releaseBlockingClient() {
    if (this.blockingClient) {
      this.blockingClient.disconnect();
      this.blockingClient = null;
    }
  }

  private async runBlockingLoop() {
    try {
      while (!this.closed && this.channels.size > 0) {
        const keys: string[] = [];
        const cursors: string[] = [];
        for (const [streamKey, channel] of this.channels.entries()) {
          if (channel.cursor !== null && channel.subscribers.size > 0) {
            keys.push(streamKey);
            cursors.push(channel.cursor);
          }
        }

        if (keys.length === 0) {
          await Bun.sleep(20);
          continue;
        }

        if (!this.blockingClient) {
          this.blockingClient = this.createBlockingClient();
          this.blockingConnectionsCreated += 1;
        }

        try {
          const raw = (await this.blockingClient.xread(
            "COUNT",
            LIVE_BATCH_SIZE,
            "BLOCK",
            this.blockMs,
            "STREAMS",
            ...keys,
            ...cursors,
          )) as RawStreamBatch | null;

          if (!raw) {
            continue;
          }
          for (const [streamKey, entries] of raw) {
            this.dispatchLiveEntries(streamKey, entries);
          }
        } catch (error) {
          if (this.closed || this.channels.size === 0) {
            break;
          }
          this.onError?.(error);
          await Bun.sleep(this.retryDelayMs);
        }
      }
    } finally {
      this.loopRunning = false;
      this.releaseBlockingClient();
      if (!this.closed && this.channels.size > 0) {
        this.ensureLoopRunning();
      }
    }
  }

  private dispatchLiveEntries(streamKey: string, entries: [string, string[]][]) {
    const channel = this.channels.get(streamKey);
    if (!channel) {
      return;
    }
    for (const [id, fields] of entries) {
      channel.cursor = id;
      const event = parseStreamEntry(id, fields);
      for (const subscriber of channel.subscribers) {
        if (subscriber.unsubscribed) {
          continue;
        }
        if (subscriber.buffered !== null) {
          subscriber.buffered.push(event);
          continue;
        }
        if (compareStreamIds(event.id, subscriber.lastDeliveredId) <= 0) {
          continue;
        }
        subscriber.lastDeliveredId = event.id;
        subscriber.onEvent(event);
        if (event.done) {
          subscriber.unsubscribed = true;
          channel.subscribers.delete(subscriber);
        }
      }
    }
    if (channel.subscribers.size === 0 && this.channels.get(streamKey) === channel) {
      this.channels.delete(streamKey);
    }
  }
}
