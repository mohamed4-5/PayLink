import { Global, Module } from '@nestjs/common';
import {
  EVENT_BUS_PORT,
  InProcessEventBus,
  RedisStreamsEventBus,
  type EventBusPort,
} from './event-bus.js';

@Global()
@Module({
  providers: [
    {
      provide: EVENT_BUS_PORT,
      useFactory: (): EventBusPort => {
        const redisUrl = process.env.REDIS_URL?.trim();
        if (redisUrl) {
          return new RedisStreamsEventBus(redisUrl);
        }
        return new InProcessEventBus();
      },
    },
  ],
  exports: [EVENT_BUS_PORT],
})
export class EventsModule {}
