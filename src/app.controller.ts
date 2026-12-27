import {
  Controller,
  Get,
  Header,
  ServiceUnavailableException,
} from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseService } from './database/database.service.js';

let openApiCache: string | null = null;

@Controller()
export class AppController {
  constructor(private readonly database: DatabaseService) {}

  /** Liveness + database readiness (used by Docker and the deploy health check). */
  @Get('health')
  async health() {
    try {
      await this.database.query('SELECT 1');
    } catch {
      throw new ServiceUnavailableException({
        status: 'error',
        database: 'down',
      });
    }
    return {
      status: 'ok',
      database: 'up',
      version: process.env.APP_VERSION ?? 'dev',
    };
  }

  @Get('openapi.yaml')
  @Header('content-type', 'application/yaml')
  openApi() {
    openApiCache ??= readFileSync(
      join(process.cwd(), 'docs', 'openapi.yaml'),
      'utf8',
    );
    return openApiCache;
  }

  /** Swagger UI for the OpenAPI document. */
  @Get('docs')
  @Header('content-type', 'text/html')
  swaggerUi() {
    return `<!doctype html><html><head><title>PayLink API</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css"></head>
<body><div id="ui"></div><script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:'/openapi.yaml',dom_id:'#ui'})</script></body></html>`;
  }
}
