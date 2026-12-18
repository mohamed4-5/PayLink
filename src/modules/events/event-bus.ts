import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import * as net from 'node:net';

export type DomainEventTopic =
  | 'payment.completed'
  | 'payment.failed'
  | 'reconciliation.completed';

export interface DomainEvent {
  readonly id: string;
  readonly topic: DomainEventTopic;
  readonly occurredAt: string;
  readonly payload: Record<string, unknown>;
}

export type DomainEventHandler = (event: DomainEvent) => Promise<void> | void;

export interface EventBusPort {
  publish(event: DomainEvent): Promise<void>;
  subscribe(topic: DomainEventTopic, handler: DomainEventHandler): () => void;
}

export const EVENT_BUS_PORT = Symbol('EVENT_BUS_PORT');

@Injectable()
export class InProcessEventBus implements EventBusPort {
  private readonly logger = new Logger(InProcessEventBus.name);
  private readonly subscribers = new Map<DomainEventTopic, Set<DomainEventHandler>>();

  async publish(event: DomainEvent): Promise<void> {
    const handlers = this.subscribers.get(event.topic);
    if (!handlers || handlers.size === 0) return;
    for (const handler of handlers) {
      try {
        await handler(event);
      } catch (err) {
        this.logger.warn(
          `Subscriber failed for ${event.topic} (${event.id}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  subscribe(topic: DomainEventTopic, handler: DomainEventHandler): () => void {
    let set = this.subscribers.get(topic);
    if (!set) {
      set = new Set();
      this.subscribers.set(topic, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }
}

export function encodeRespCommand(args: readonly string[]): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const bytes = Buffer.byteLength(arg, 'utf8');
    parts.push(`$${bytes}\r\n${arg}\r\n`);
  }
  return Buffer.from(parts.join(''), 'utf8');
}

export class RedisStreamsEventBus implements EventBusPort, OnModuleDestroy {
  private readonly logger = new Logger(RedisStreamsEventBus.name);
  private readonly subscribers = new Map<DomainEventTopic, Set<DomainEventHandler>>();
  private readonly streamKey = 'paylink:events';
  private readonly groupName = 'paylink-workers';
  private readonly consumerName: string;
  private polling = false;
  private stopped = false;

  constructor(
    private readonly redisUrl: string,
    consumerName = `worker-${process.pid}`,
  ) {
    this.consumerName = consumerName;
  }

  async publish(event: DomainEvent): Promise<void> {
    const payloadJson = JSON.stringify(event);
    await this.sendCommand([
      'XADD',
      this.streamKey,
      '*',
      'topic',
      event.topic,
      'event',
      payloadJson,
    ]);
  }

  subscribe(topic: DomainEventTopic, handler: DomainEventHandler): () => void {
    let set = this.subscribers.get(topic);
    if (!set) {
      set = new Set();
      this.subscribers.set(topic, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  async startConsumer(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    this.stopped = false;
    try {
      await this.sendCommand([
        'XGROUP',
        'CREATE',
        this.streamKey,
        this.groupName,
        '$',
        'MKSTREAM',
      ]);
    } catch {
      // BUSYGROUP when group already exists
    }
    void this.pollLoop();
  }

  private async pollLoop(): Promise<void> {
    while (!this.stopped) {
      try {
        const raw = await this.sendCommand([
          'XREADGROUP',
          'GROUP',
          this.groupName,
          this.consumerName,
          'COUNT',
          '10',
          'BLOCK',
          '1000',
          'STREAMS',
          this.streamKey,
          '>',
        ]);
        const messages = parseStreamEntries(raw);
        for (const msg of messages) {
          const handlers = this.subscribers.get(msg.event.topic);
          if (handlers) {
            for (const h of handlers) {
              await h(msg.event);
            }
          }
          await this.sendCommand(['XACK', this.streamKey, this.groupName, msg.entryId]);
        }
      } catch (err) {
        if (!this.stopped) {
          this.logger.warn(
            `Redis Streams poll error: ${err instanceof Error ? err.message : String(err)}`,
          );
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    }
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.polling = false;
  }

  async sendCommand(args: readonly string[]): Promise<string> {
    const parsed = new URL(this.redisUrl);
    const host = parsed.hostname || 'localhost';
    const port = Number(parsed.port || 6379);

    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port }, () => {
        socket.write(encodeRespCommand(args));
      });
      let data = '';
      socket.setTimeout(3000);
      socket.on('data', (chunk) => {
        data += chunk.toString('utf8');
        // Complete RESP frame heuristics for single-command request/reply
        if (data.endsWith('\r\n')) {
          socket.end();
        }
      });
      socket.on('end', () => {
        if (data.startsWith('-')) {
          reject(new Error(data.slice(1).trim()));
        } else {
          resolve(data);
        }
      });
      socket.on('timeout', () => {
        socket.destroy(new Error('Redis TCP command timeout'));
      });
      socket.on('error', reject);
    });
  }
}

export function parseStreamEntries(
  raw: string,
): Array<{ entryId: string; event: DomainEvent }> {
  const entries: Array<{ entryId: string; event: DomainEvent }> = [];
  const lines = raw.split('\r\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line && /^\d+-\d+$/.test(line)) {
      const entryId = line;
      for (let j = i + 1; j < Math.min(i + 10, lines.length); j += 1) {
        if (lines[j]?.startsWith('{"id":')) {
          try {
            const event = JSON.parse(lines[j]) as DomainEvent;
            entries.push({ entryId, event });
          } catch {
            // Skip malformed JSON
          }
          break;
        }
      }
    }
  }
  return entries;
}
