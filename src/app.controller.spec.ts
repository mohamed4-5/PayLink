import { ServiceUnavailableException } from '@nestjs/common';
import { AppController } from './app.controller.js';
import type { DatabaseService } from './database/database.service.js';

describe('AppController', () => {
  it('health returns ok when the database answers', async () => {
    const db = {
      query: vi.fn().mockResolvedValue({ rows: [] }),
    } as unknown as DatabaseService;
    await expect(new AppController(db).health()).resolves.toMatchObject({
      status: 'ok',
      database: 'up',
    });
  });

  it('health fails with 503 when the database is down', async () => {
    const db = {
      query: vi.fn().mockRejectedValue(new Error('down')),
    } as unknown as DatabaseService;
    await expect(new AppController(db).health()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
