import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { CoreModule } from '../app-wiring/core.module.js';
import { ApiModule } from '../app-wiring/api.module.js';

/** Same modules as the API, without an HTTP server. */
@Module({ imports: [DatabaseModule, CoreModule, ApiModule] })
export class WorkerModule {}
