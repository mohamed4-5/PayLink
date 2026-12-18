import { describe, expect, it, vi } from 'vitest';
import { ConfigService } from '../../shared/config.service.js';
import { NotificationService } from '../notifications/notification.service.js';
import {
  encodeRespCommand,
  InProcessEventBus,
  parseStreamEntries,
  RedisStreamsEventBus,
  type DomainEvent,
} from './event-bus.js';

describe('EventBus (InProcess + Redis Streams)', () => {
  it('InProcessEventBus dispatches published domain events and isolates handler errors', async () => {
    const bus = new InProcessEventBus();
    const received: DomainEvent[] = [];

    bus.subscribe('payment.completed', () => {
      throw new Error('non-fatal subscriber error');
    });
    const unsub = bus.subscribe('payment.completed', (evt) => {
      received.push(evt);
    });

    await bus.publish({
      id: 'evt-1',
      topic: 'payment.completed',
      occurredAt: '2026-12-18T23:00:00.000Z',
      payload: { paymentId: 'p-1', amountPiasters: '10000' },
    });
    unsub();
    await bus.publish({
      id: 'evt-1b',
      topic: 'payment.completed',
      occurredAt: '2026-12-18T23:00:01.000Z',
      payload: { paymentId: 'p-2', amountPiasters: '10000' },
    });

    expect(received).toHaveLength(1);
    expect(received[0].payload.paymentId).toBe('p-1');
  });

  it('encodes RESP2 commands, parses XREADGROUP frames, and publishes via RedisStreamsEventBus', async () => {
    const encoded = encodeRespCommand([
      'XADD',
      'paylink:events',
      '*',
      'topic',
      'payment.completed',
    ]).toString('utf8');
    expect(encoded).toContain('*5\r\n$4\r\nXADD\r\n');

    const sampleEvent: DomainEvent = {
      id: 'evt-2',
      topic: 'reconciliation.completed',
      occurredAt: '2026-12-18T23:00:00.000Z',
      payload: { fileId: 'f-1' },
    };
    const fakeFrame = `*1\r\n*2\r\n$14\r\npaylink:events\r\n*1\r\n*2\r\n$15\r\n1734562800000-0\r\n*4\r\n$5\r\ntopic\r\n$24\r\nreconciliation.completed\r\n$5\r\nevent\r\n$${Buffer.byteLength(JSON.stringify(sampleEvent))}\r\n${JSON.stringify(sampleEvent)}\r\n`;
    const parsed = parseStreamEntries(fakeFrame);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].entryId).toBe('1734562800000-0');
    expect(parsed[0].event.id).toBe('evt-2');

    const redisBus = new RedisStreamsEventBus('redis://redis:6379');
    const sendSpy = vi
      .spyOn(redisBus, 'sendCommand')
      .mockResolvedValue('$15\r\n1734562800000-0\r\n');

    await redisBus.publish(sampleEvent);
    expect(sendSpy).toHaveBeenCalledWith([
      'XADD',
      'paylink:events',
      '*',
      'topic',
      'reconciliation.completed',
      'event',
      JSON.stringify(sampleEvent),
    ]);
    redisBus.onModuleDestroy();
  });

  it('routes NotificationService asynchronously over EventBus when EVENT_BUS_ASYNC and EVENT_BUS_WORKER are enabled', async () => {
    const bus = new InProcessEventBus();
    const config = new ConfigService();
    const sentMessages: string[] = [];

    const prevAsync = process.env.EVENT_BUS_ASYNC;
    const prevWorker = process.env.EVENT_BUS_WORKER;
    process.env.EVENT_BUS_ASYNC = 'true';
    process.env.EVENT_BUS_WORKER = 'true';

    try {
      const apiNotifier = new NotificationService(
        config,
        undefined,
        undefined,
        bus,
      );
      const workerNotifier = new NotificationService(
        config,
        undefined,
        {
          send: async (r) => {
            sentMessages.push(`${r.channel}:${r.message}`);
          },
        },
        bus,
      );
      workerNotifier.onModuleInit();

      await apiNotifier.notify({
        paymentId: 'pay-evt-1',
        recipientAccountId: 'cust-evt-1',
        reference: 'REF-EVT-1',
        type: 'COMPLETED',
        amountPiasters: 10000n,
        totalPiasters: 10250n,
        occurredAt: new Date('2026-12-18T23:00:00Z'),
      });

      expect(apiNotifier.getAll()).toHaveLength(0);
      expect(sentMessages).toHaveLength(2);
      expect(workerNotifier.getAll()).toHaveLength(2);
    } finally {
      if (prevAsync === undefined) delete process.env.EVENT_BUS_ASYNC;
      else process.env.EVENT_BUS_ASYNC = prevAsync;
      if (prevWorker === undefined) delete process.env.EVENT_BUS_WORKER;
      else process.env.EVENT_BUS_WORKER = prevWorker;
    }
  });
});
