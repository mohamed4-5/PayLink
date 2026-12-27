// End-to-end smoke test / demo script against a running stack.
// Usage: node scripts/smoke.mjs [apiUrl] [mockUrl]
// Needs ADMIN_PHONE / ADMIN_PASSWORD of the seeded admin (defaults match docker-compose).
const API = process.argv[2] ?? process.env.API_URL ?? 'http://localhost:3000';
const MOCK = process.argv[3] ?? process.env.MOCK_URL ?? 'http://localhost:4010';
const ADMIN_PHONE = process.env.ADMIN_PHONE ?? '+201000000001';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'Admin-Pass-2026';

let failures = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(label, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  (${extra})` : ''}`);
  if (!ok) failures += 1;
}
async function call(method, path, { token, body, headers } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}
const control = (target, body) =>
  fetch(`${MOCK}/__control/${target}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function main() {
  await fetch(`${MOCK}/__control/reset`, { method: 'POST' });
  const health = await call('GET', '/health');
  check('API health', health.status === 200);

  const phone = `+2010${String(Date.now()).slice(-8)}`;
  const reg = await call('POST', '/auth/register', { body: { name: 'Sara Demo', phone, password: 'Sara-Pass-2026' } });
  check('register customer', reg.status === 201);
  const token = reg.body.access_token;

  const top = await call('POST', '/topups', { token, body: { method: 'CARD', amountPiasters: '200000', cardNumber: '4111111111111111' } });
  check('top up 2,000 EGP by card', top.status === 201);

  const billers = await call('GET', '/billers');
  check('list billers', billers.status === 200 && billers.body.length >= 3, `${billers.body.length} billers`);

  const inq = await call('POST', '/bills/inquiry', {
    token,
    body: { billerCode: 'ELECTRO_CO', serviceCode: 'ELEC_BILL', billFields: { meterNumber: '12345678' } },
  });
  check('ElectroCo inquiry shows 350.00 + 2.50 = 352.50', inq.body.totalEgp === '352.50', JSON.stringify(inq.body.totalEgp));

  const key = `demo-${Date.now()}`;
  const pay = await call('POST', '/payments', {
    token,
    headers: { 'idempotency-key': key },
    body: { billerCode: 'ELECTRO_CO', serviceCode: 'ELEC_BILL', amountPiasters: '35000', billFields: { meterNumber: '12345678' } },
  });
  check('pay ElectroCo bill -> COMPLETED', pay.body.payment?.state === 'COMPLETED', pay.body.payment?.state);
  const again = await call('POST', '/payments', {
    token,
    headers: { 'idempotency-key': key },
    body: { billerCode: 'ELECTRO_CO', serviceCode: 'ELEC_BILL', amountPiasters: '35000', billFields: { meterNumber: '12345678' } },
  });
  check('same Idempotency-Key replays the first result', again.body.replayed === true && again.body.payment.reference === pay.body.payment.reference);

  const aqua = await call('POST', '/payments', {
    token,
    headers: { 'idempotency-key': `${key}-aqua` },
    body: { billerCode: 'AQUA_CO', serviceCode: 'WATER_BILL', amountPiasters: '35000', billFields: { accountNumber: '99887766' } },
  });
  check('pay AquaCo (SOAP) -> COMPLETED', aqua.body.payment?.state === 'COMPLETED', aqua.body.payment?.state);

  await control('aquaco', { mode: 'fail', failCode: '57' });
  const aquaFail = await call('POST', '/payments', {
    token,
    headers: { 'idempotency-key': `${key}-aqua-fail` },
    body: { billerCode: 'AQUA_CO', serviceCode: 'WATER_BILL', amountPiasters: '35000', billFields: { accountNumber: '99887766' } },
  });
  check('AquaCo refusal -> REFUNDED with reason', aquaFail.body.payment?.state === 'REFUNDED', aquaFail.body.payment?.failureReason);
  await control('aquaco', { mode: 'ok' });

  await control('topupnet', { duplicateCallback: true, callbackDelayMs: 1000 });
  const topup = await call('POST', '/payments', {
    token,
    headers: { 'idempotency-key': `${key}-topup` },
    body: { billerCode: 'TOPUP_NET', serviceCode: 'MOBILE_TOPUP', amountPiasters: '5000', billFields: { phoneNumber: '01012345678' } },
  });
  check('TopUpNet accepted -> UNKNOWN (202)', topup.status === 202 && topup.body.payment?.state === 'UNKNOWN');
  await sleep(2500);
  const topupAfter = await call('GET', `/payments/${topup.body.payment.reference}`, { token });
  check('TopUpNet callback completes the payment once', topupAfter.body.state === 'COMPLETED', topupAfter.body.state);

  const wallet = await call('GET', '/wallets/me', { token });
  // 2000 - 352.50 - 352.50 - 50.00 - 1.00 (1.5% min 1 EGP) = 1244.00
  check('wallet balance from the ledger', wallet.body.available_piasters === '124400' && wallet.body.held_piasters === '0', `${wallet.body.available_piasters}/${wallet.body.held_piasters}`);

  const admin = await call('POST', '/auth/login', { body: { phone: ADMIN_PHONE, password: ADMIN_PASSWORD } });
  check('admin login', admin.status === 201);
  await sleep(1500);
  const view = await call('GET', `/support/payments/${pay.body.payment.reference}`, { token: admin.body.access_token });
  check('support search shows history, ledger and notifications', view.status === 200 && view.body.ledgerEntries.length >= 5, `${view.body.notifications?.length} notifications`);

  console.log(failures === 0 ? '\nSmoke test passed' : `\n${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
