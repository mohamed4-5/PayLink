import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';

/**
 * Starts the real application (PostgreSQL from DATABASE_URL) and the mock
 * billers as a child process. Biller timeout is scaled down to 1 s so the
 * "12 second" case runs in 1.5 s.
 */
export interface TestStack {
  app: INestApplication<App>;
  mockUrl: string;
  http: () => ReturnType<typeof request>;
  control: (target: string, body: Record<string, unknown>) => Promise<void>;
  mockState: () => Promise<any>;
  close: () => Promise<void>;
}

export const SCALED_TIMEOUT_MS = 1000;

async function waitFor(url: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

export async function startStack(): Promise<TestStack> {
  const port = 4100 + Math.floor(Math.random() * 800);
  const mockUrl = `http://127.0.0.1:${port}`;
  const mock: ChildProcess = spawn(
    process.execPath,
    [join(process.cwd(), 'mock-billers', 'server.mjs')],
    {
      env: {
        ...process.env,
        PORT: String(port),
        AQUACO_MIN_LATENCY_MS: '0',
        AQUACO_MAX_LATENCY_MS: '50',
        TOPUPNET_CALLBACK_DELAY_MS: '600000',
      },
      stdio: 'ignore',
    },
  );
  await waitFor(`${mockUrl}/health`);

  process.env.MOCK_BILLERS_URL = mockUrl;
  process.env.BILLER_TIMEOUT_MS = String(SCALED_TIMEOUT_MS);
  process.env.BILLER_CALLBACK_TOKEN = 'test-callback-token';
  process.env.ELECTROCO_API_VERSION ??= 'v2';
  process.env.JWT_SECRET ??=
    'paylink-ci-testing-secret-2026-not-for-production';
  process.env.ADMIN_PHONE = '+201999999999';
  process.env.ADMIN_PASSWORD = 'E2E-Admin-Pass-2026';

  // Imported after the environment is set, because module wiring reads it.
  const { AppModule } = await import('../../src/app.module.js');
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleRef.createNestApplication<INestApplication<App>>();
  await app.init();

  const control = async (target: string, body: Record<string, unknown>) => {
    await fetch(`${mockUrl}/__control/${target}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  };
  await control('reset', {});

  return {
    app,
    mockUrl,
    http: () => request(app.getHttpServer()),
    control,
    mockState: async () => (await fetch(`${mockUrl}/__control`)).json(),
    close: async () => {
      await app.close();
      mock.kill();
    },
  };
}

let counter = 0;
export function uniquePhone(): string {
  counter += 1;
  return `+2011${String(Date.now()).slice(-6)}${String(counter).padStart(2, '0')}`;
}

export async function newCustomer(stack: TestStack, topUpPiasters = '100000') {
  const reg = await stack
    .http()
    .post('/auth/register')
    .send({
      name: 'Test Customer',
      phone: uniquePhone(),
      password: 'Customer-Pass-2026',
    })
    .expect(201);
  const token: string = reg.body.access_token;
  if (topUpPiasters !== '0') {
    await stack
      .http()
      .post('/topups')
      .set('authorization', `Bearer ${token}`)
      .send({
        method: 'CARD',
        amountPiasters: topUpPiasters,
        cardNumber: '4111111111111111',
      })
      .expect(201);
  }
  return { token, id: reg.body.account.id as string };
}

export async function adminToken(stack: TestStack): Promise<string> {
  const res = await stack
    .http()
    .post('/auth/login')
    .send({ phone: '+201999999999', password: 'E2E-Admin-Pass-2026' })
    .expect(201);
  return res.body.access_token;
}

export const electro = (amount = '35000') => ({
  billerCode: 'ELECTRO_CO',
  serviceCode: 'ELEC_BILL',
  amountPiasters: amount,
  billFields: { meterNumber: '12345678' },
});

export const aqua = (amount = '35000') => ({
  billerCode: 'AQUA_CO',
  serviceCode: 'WATER_BILL',
  amountPiasters: amount,
  billFields: { accountNumber: '99887766' },
});

export const topUpNet = (amount = '5000') => ({
  billerCode: 'TOPUP_NET',
  serviceCode: 'MOBILE_TOPUP',
  amountPiasters: amount,
  billFields: { phoneNumber: '01012345678' },
});
