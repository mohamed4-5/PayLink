// PayLink mock billers + SMS/push providers. Plain Node.js, no dependencies.
// Each biller follows the contract in docs/biller-contracts.md and can be told
// to fail on purpose through POST /__control/:target.
import { createServer } from 'node:http';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const PORT = Number(process.env.PORT ?? 4010);
const V2_SECRET = process.env.ELECTROCO_V2_SECRET ?? 'dev-electroco-v2-secret';
const AQUA_MIN = Number(process.env.AQUACO_MIN_LATENCY_MS ?? 2000);
const AQUA_MAX = Number(process.env.AQUACO_MAX_LATENCY_MS ?? 4000);
const TOPUP_CALLBACK_DELAY = Number(process.env.TOPUPNET_CALLBACK_DELAY_MS ?? 5000);

const defaults = () => ({
  mode: 'ok', // ok | fail | timeout | down
  latencyMs: 0,
  failCode: null,
  billAmountPiasters: 35000,
  duplicateCallback: false,
  callbackDelayMs: TOPUP_CALLBACK_DELAY,
});
const control = {
  electroco: defaults(),
  aquaco: defaults(),
  topupnet: defaults(),
  sms: defaults(),
  push: defaults(),
};
// reference -> { biller, amountPiasters, status, billerRef, receivedAt }
const payments = new Map();
const sent = { sms: [], push: [] };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const toEgp = (p) => `${Math.trunc(p / 100)}.${String(p % 100).padStart(2, '0')}`;
const fromEgp = (s) => {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(s ?? '').trim());
  return m ? Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0')) : NaN;
};

function send(res, status, body, type = 'application/json') {
  const text = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(status, { 'content-type': type });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

/** Applies latency / down / timeout behaviour. Returns true if the request was answered. */
async function behave(target, res) {
  const c = control[target];
  if (c.latencyMs > 0) await sleep(c.latencyMs);
  if (c.mode === 'down') {
    send(res, 503, { error: `${target} is down` });
    return true;
  }
  if (c.mode === 'timeout') await sleep(Math.max(c.latencyMs, 12000));
  return false;
}

function record(biller, reference, amountPiasters, status) {
  const existing = payments.get(reference);
  if (existing) return existing; // the reference is the idempotency key
  const p = {
    biller,
    reference,
    amountPiasters,
    status,
    billerRef: `${biller.toUpperCase().slice(0, 3)}-${randomUUID().slice(0, 8)}`,
    receivedAt: new Date().toISOString(),
  };
  payments.set(reference, p);
  return p;
}

// ---------------- ElectroCo v1 ----------------
async function electroV1(req, res, path, url) {
  if (await behave('electroco', res)) return;
  const c = control.electroco;
  if (req.method === 'GET' && path === '/v1/bills') {
    return send(res, 200, { meter_number: url.searchParams.get('meter_number'), amount_due: toEgp(c.billAmountPiasters) });
  }
  if (req.method === 'POST' && path === '/v1/payments') {
    const body = JSON.parse((await readBody(req)) || '{}');
    if (c.mode === 'fail') {
      return send(res, 422, { status: 'FAILED', error_code: c.failCode ?? 'E-METER-CLOSED', message: 'Meter account is closed' });
    }
    const p = record('electroco', body.reference, fromEgp(body.amount), 'PAID');
    return send(res, 200, { status: p.status, electro_ref: p.billerRef });
  }
  const m = /^\/v1\/payments\/(.+)$/.exec(path);
  if (req.method === 'GET' && m) {
    const p = payments.get(decodeURIComponent(m[1]));
    return p ? send(res, 200, { status: p.status, electro_ref: p.billerRef }) : send(res, 404, { status: 'NOT_FOUND' });
  }
  send(res, 404, { error: 'not found' });
}

// ---------------- ElectroCo v2 (signed, piasters) ----------------
function verifyV2(req, path, body) {
  const ts = req.headers['x-electro-timestamp'] ?? '';
  const sig = req.headers['x-electro-signature'] ?? '';
  const expected = createHmac('sha256', V2_SECRET).update(`${ts}.${req.method}.${path}.${body}`).digest('hex');
  const a = Buffer.from(String(sig));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function electroV2(req, res, path) {
  const body = await readBody(req);
  if (!verifyV2(req, path, body)) return send(res, 401, { error: 'bad signature' });
  if (await behave('electroco', res)) return;
  const c = control.electroco;
  let m = /^\/v2\/bills\/(.+)$/.exec(path);
  if (req.method === 'GET' && m) return send(res, 200, { meterId: decodeURIComponent(m[1]), dueAmountPiasters: c.billAmountPiasters });
  if (req.method === 'POST' && path === '/v2/payments') {
    const b = JSON.parse(body || '{}');
    if (c.mode === 'fail') return send(res, 200, { result: 'DECLINED', reasonCode: c.failCode ?? 'METER_CLOSED' });
    const p = record('electroco', b.paymentRef, Number(b.amountPiasters), 'PAID');
    return send(res, 200, { result: 'SUCCESS', transactionId: p.billerRef });
  }
  m = /^\/v2\/payments\/(.+)$/.exec(path);
  if (req.method === 'GET' && m) {
    const p = payments.get(decodeURIComponent(m[1]));
    if (!p) return send(res, 404, { result: 'UNKNOWN_REF' });
    return send(res, 200, { result: p.status === 'PAID' ? 'SUCCESS' : 'DECLINED', transactionId: p.billerRef });
  }
  send(res, 404, { error: 'not found' });
}

// ---------------- AquaCo (SOAP XML) ----------------
const tag = (xml, t) => (new RegExp(`<(?:\\w+:)?${t}>([^<]*)</(?:\\w+:)?${t}>`).exec(xml) ?? [])[1];
const soap = (action, inner) =>
  `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="urn:aquaco:billing"><soapenv:Body><aq:${action}Response>${inner}</aq:${action}Response></soapenv:Body></soapenv:Envelope>`;

async function aquaco(req, res, path) {
  if (req.method !== 'POST' || path !== '/soap') return send(res, 404, { error: 'not found' });
  await sleep(AQUA_MIN + Math.random() * Math.max(0, AQUA_MAX - AQUA_MIN));
  if (await behave('aquaco', res)) return;
  const c = control.aquaco;
  const xml = await readBody(req);
  const action = String(req.headers.soapaction ?? '').split('#')[1];
  const x = 'text/xml';
  if (action === 'InquireBill') {
    return send(res, 200, soap(action, `<aq:ResultCode>00</aq:ResultCode><aq:AmountDue>${toEgp(c.billAmountPiasters)}</aq:AmountDue>`), x);
  }
  if (action === 'PayBill') {
    const amount = fromEgp(tag(xml, 'Amount'));
    if (c.mode === 'fail') return send(res, 200, soap(action, `<aq:ResultCode>${c.failCode ?? '57'}</aq:ResultCode>`), x);
    if (amount > c.billAmountPiasters) return send(res, 200, soap(action, `<aq:ResultCode>51</aq:ResultCode>`), x);
    const p = record('aquaco', tag(xml, 'TxnRef'), amount, 'PAID');
    return send(res, 200, soap(action, `<aq:ResultCode>00</aq:ResultCode><aq:AquaRef>${p.billerRef}</aq:AquaRef>`), x);
  }
  if (action === 'QueryPayment') {
    const p = payments.get(tag(xml, 'TxnRef'));
    return send(res, 200, soap(action, p ? `<aq:ResultCode>00</aq:ResultCode><aq:AquaRef>${p.billerRef}</aq:AquaRef>` : `<aq:ResultCode>25</aq:ResultCode>`), x);
  }
  send(res, 500, soap('Fault', '<aq:ResultCode>96</aq:ResultCode>'), x);
}

// ---------------- TopUpNet (async) ----------------
async function fireCallback(p, url, status) {
  const body = { ref: p.reference, topup_id: p.billerRef, status, ...(status === 'failed' ? { reason: 'Number not eligible for top-up', error_code: 'TN-41' } : {}) };
  try {
    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch (e) {
    console.error('callback failed', e.message);
  }
}

async function topupnet(req, res, path) {
  if (await behave('topupnet', res)) return;
  const c = control.topupnet;
  if (req.method === 'POST' && path === '/api/topups') {
    const b = JSON.parse((await readBody(req)) || '{}');
    const existed = payments.has(b.ref);
    const p = record('topupnet', b.ref, Number(b.amount_piasters), 'PENDING');
    if (!existed) {
      const final = c.mode === 'fail' ? 'failed' : 'success';
      setTimeout(async () => {
        p.status = final === 'success' ? 'PAID' : 'FAILED';
        await fireCallback(p, b.callback_url, final);
        if (c.duplicateCallback) await fireCallback(p, b.callback_url, final);
      }, c.callbackDelayMs);
    }
    return send(res, 202, { status: 'ACCEPTED', topup_id: p.billerRef });
  }
  const m = /^\/api\/topups\/(.+)$/.exec(path);
  if (req.method === 'GET' && m) {
    const p = payments.get(decodeURIComponent(m[1]));
    if (!p) return send(res, 404, { error: 'unknown ref' });
    const status = p.status === 'PAID' ? 'SUCCESS' : p.status === 'FAILED' ? 'FAILED' : 'PENDING';
    return send(res, 200, { status, topup_id: p.billerRef });
  }
  send(res, 404, { error: 'not found' });
}

// ---------------- SMS / push providers ----------------
async function provider(target, req, res) {
  if (await behave(target, res)) return;
  const body = JSON.parse((await readBody(req)) || '{}');
  if (control[target].mode === 'fail') return send(res, 500, { error: `${target} rejected message` });
  sent[target].push({ ...body, at: new Date().toISOString() });
  send(res, 200, { id: randomUUID(), status: 'QUEUED' });
}

// ---------------- Settlement files ----------------
function settlement(biller, url, res) {
  const date = url.searchParams.get('date') ?? new Date().toISOString().slice(0, 10);
  const rows = [...payments.values()].filter((p) => p.biller === biller && p.receivedAt.startsWith(date) && p.status !== 'PENDING');
  const csv = ['payment_reference,biller_reference,amount_egp,status', ...rows.map((p) => `${p.reference},${p.billerRef},${toEgp(p.amountPiasters)},${p.status}`)].join('\n');
  send(res, 200, `${csv}\n`, 'text/csv');
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const [, first, ...rest] = url.pathname.split('/');
    const path = `/${rest.join('/')}`;
    if (url.pathname === '/health') return send(res, 200, { status: 'ok' });
    if (first === '__control' && req.method === 'POST') {
      const target = rest[0];
      if (target === 'reset') {
        for (const k of Object.keys(control)) control[k] = defaults();
        payments.clear();
        sent.sms.length = 0;
        sent.push.length = 0;
        return send(res, 200, { reset: true });
      }
      if (!control[target]) return send(res, 404, { error: 'unknown target' });
      Object.assign(control[target], JSON.parse((await readBody(req)) || '{}'));
      return send(res, 200, control[target]);
    }
    if (first === '__control') return send(res, 200, { control, payments: [...payments.values()], sent });
    if (path === '/settlement.csv') return settlement(first, url, res);
    if (first === 'electroco') return path.startsWith('/v2/') ? electroV2(req, res, path) : electroV1(req, res, path, url);
    if (first === 'aquaco') return aquaco(req, res, path);
    if (first === 'topupnet') return topupnet(req, res, path);
    if (first === 'sms' || first === 'push') return provider(first, req, res);
    send(res, 404, { error: 'not found' });
  } catch (error) {
    console.error(error);
    if (!res.headersSent) send(res, 500, { error: error.message });
  }
});

server.listen(PORT, () => console.log(`mock billers listening on :${PORT}`));
