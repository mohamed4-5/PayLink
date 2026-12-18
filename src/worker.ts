import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import {
  EVENT_BUS_PORT,
  RedisStreamsEventBus,
  type EventBusPort,
} from './modules/events/event-bus.js';

async function bootstrapWorker() {
  const app = await NestFactory.createApplicationContext(AppModule);
  const bus = app.get<EventBusPort>(EVENT_BUS_PORT);
  if (bus instanceof RedisStreamsEventBus) {
    await bus.startConsumer();
    Logger.log('PayLink Redis Streams worker started', 'WorkerBootstrap');
  } else {
    Logger.log(
      'PayLink worker started with InProcessEventBus (set REDIS_URL for Redis Streams)',
      'WorkerBootstrap',
    );
  }
}

void bootstrapWorker();
