import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

const PORT = Number(process.env.PORT ?? 4001);
const DEFAULT_DELAY_MS = Number(process.env.MOCK_DELAY_MS ?? 0);
const SIGNING_SECRET =
  process.env.ELECTROCO_SIGNING_SECRET ?? 'electroco-dev-hmac-secret-2026';

const payments = new Map();
let fault = { delayMs: DEFAULT_DELAY_MS, refuseCode: null, outage: false };

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function verifySignature(req, rawBody) {
  const ts = req.headers['x-electroco-timestamp'];
  const sig = req.headers['x-electroco-signature'];
  if (typeof ts !== 'string' || typeof sig !== 'string') return false;
  const expected = createHmac('sha256', SIGNING_SECRET)
    .update(`${ts}.${rawBody}`)
    .digest('hex');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const delayHeader = Number(req.headers['x-mock-delay-ms'] ?? '');
  const refuseHeader = req.headers['x-mock-refuse-code'];
  const outageHeader = req.headers['x-mock-outage'] === 'true';

  if (url.pathname === '/health') {
    return sendJson(res, 200, { status: 'ok', biller: 'ELECTROCO', version: 'v2' });
  }

  if (url.pathname === '/_admin/fault' && req.method === 'POST') {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    fault = {
      delayMs: Number(body.delayMs ?? 0),
      refuseCode: body.refuseCode ?? null,
      outage: Boolean(body.outage),
    };
    return sendJson(res, 200, { ok: true, fault });
  }

  const delay = Number.isFinite(delayHeader) && delayHeader >= 0 ? delayHeader : fault.delayMs;
  if (delay > 0) await sleep(delay);
  if (outageHeader || fault.outage) {
    return sendJson(res, 503, { outcome: 'ERROR', code: 'OUTAGE', detail: 'ElectroCo v2 outage' });
  }

  if (url.pathname.startsWith('/v2/')) {
    const raw = req.method === 'POST' ? await readBody(req) : '';
    if (!verifySignature(req, raw)) {
      return sendJson(res, 401, {
        outcome: 'FAILED',
        code: 'INVALID_SIGNATURE',
        detail: 'Missing or invalid HMAC-SHA256 signature',
      });
    }

    if (url.pathname === '/v2/bills/query' && req.method === 'POST') {
      const body = raw ? JSON.parse(raw) : {};
      const duePiasters = body.meter_id === '999999' ? '50000' : '15000';
      return sendJson(res, 200, { meter_id: body.meter_id, due_piasters: duePiasters });
    }

    if (url.pathname === '/v2/bills/pay' && req.method === 'POST') {
      const body = raw ? JSON.parse(raw) : {};
      const refuseCode = typeof refuseHeader === 'string' ? refuseHeader : fault.refuseCode;
      if (refuseCode) {
        const record = { outcome: 'FAILED', code: refuseCode, detail: `Refused: ${refuseCode}` };
        if (body.clientTxId) payments.set(body.clientTxId, record);
        return sendJson(res, 422, record);
      }
      if (body.clientTxId && payments.has(body.clientTxId)) {
        return sendJson(res, 200, payments.get(body.clientTxId));
      }
      const record = {
        outcome: 'PAID',
        provider_tx_id: `ELECV2-${Date.now()}`,
        amount_piasters: String(body.amount_piasters ?? '0'),
        detail: 'Confirmed by ElectroCo v2',
      };
      if (body.clientTxId) payments.set(body.clientTxId, record);
      return sendJson(res, 200, record);
    }

    if (url.pathname.startsWith('/v2/bills/tx/') && req.method === 'GET') {
      const ref = decodeURIComponent(url.pathname.slice('/v2/bills/tx/'.length));
      const found = payments.get(ref);
      return sendJson(res, 200, found ?? { outcome: 'UNKNOWN', detail: 'Not found' });
    }
  }

  return sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, () => {
  console.log(`ElectroCo mock v2 (HMAC-signed, piasters) listening on :${PORT}`);
});
