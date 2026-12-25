import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from './../src/app.module.js';
import { DatabaseService } from './../src/database/database.service.js';

describe('PayLink API (e2e)', () => {
  let app: INestApplication<App> | undefined;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it('GET /health should return OK', async () => {
    const res = await request(app!.getHttpServer()).get('/health').expect(200);
    expect(res.body).toMatchObject({ status: 'ok', database: 'up' });
  });

  it('should register, create wallet, login, and access profile', async () => {
    const phone = `+1${String(Date.now()).slice(-10)}`;
    const password = 'E2E-Test-Password-2026!';

    // 1. Register
    const registerResponse = await request(app!.getHttpServer())
      .post('/auth/register')
      .send({
        name: 'E2E Test User',
        phone,
        password,
      })
      .expect(201);

    const account = registerResponse.body.account;
    const registerToken = registerResponse.body.access_token;

    expect(account).toBeDefined();
    expect(account.phone).toBe(phone);
    expect(account.role).toBe('CUSTOMER');
    expect(registerToken).toEqual(expect.any(String));

    // 2. Verify wallet creation in the database
    const database = app!.get(DatabaseService);

    const walletResult = await database.query<{
      id: string;
      account_id: string;
      kind: string;
      currency: string;
    }>(
      `
        SELECT id, account_id, kind, currency
        FROM wallets
        WHERE account_id = $1
          AND kind = 'USER'
      `,
      [account.id],
    );

    expect(walletResult.rows).toHaveLength(1);
    expect(walletResult.rows[0].account_id).toBe(account.id);
    expect(walletResult.rows[0].kind).toBe('USER');
    expect(walletResult.rows[0].currency).toBe('EGP');

    // 3. Login
    const loginResponse = await request(app!.getHttpServer())
      .post('/auth/login')
      .send({
        phone,
        password,
      })
      .expect(201);

    expect(loginResponse.body.access_token).toEqual(expect.any(String));
    expect(loginResponse.body.account.id).toBe(account.id);

    const accessToken = loginResponse.body.access_token;

    // 4. Access protected profile endpoint
    const profileResponse = await request(app!.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);

    expect(profileResponse.body.id).toBe(account.id);
    expect(profileResponse.body.phone).toBe(phone);
    expect(profileResponse.body.role).toBe('CUSTOMER');
  });

  it('should reject duplicate phone registration', async () => {
    const phone = `+2${String(Date.now()).slice(-10)}`;
    const user = {
      name: 'Duplicate Test User',
      phone,
      password: 'E2E-Test-Password-2026!',
    };

    await request(app!.getHttpServer())
      .post('/auth/register')
      .send(user)
      .expect(201);

    await request(app!.getHttpServer())
      .post('/auth/register')
      .send(user)
      .expect(409);
  });
});
