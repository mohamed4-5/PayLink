import http from 'node:http';

const PORT = Number(process.env.PORT ?? 4001);
const DEFAULT_DELAY_MS = Number(process.env.MOCK_DELAY_MS ?? 0);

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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const delayHeader = Number(req.headers['x-mock-delay-ms'] ?? '');
  const refuseHeader = req.headers['x-mock-refuse-code'];
  const outageHeader = req.headers['x-mock-outage'] === 'true';

  if (url.pathname === '/health') {
    return sendJson(res, 200, { status: 'ok', biller: 'ELECTROCO', version: 'v1' });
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
  if (delay > 0) {
    await sleep(delay);
  }
  if (outageHeader || fault.outage) {
    return sendJson(res, 503, { status: 'ERROR', errorCode: 'OUTAGE', message: 'ElectroCo outage' });
  }

  if (url.pathname === '/v1/inquire' && req.method === 'POST') {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const amountEgp = body.meterNumber === '999999' ? '500.00' : '150.00';
    return sendJson(res, 200, { meterNumber: body.meterNumber, amountEgp });
  }

  if (url.pathname === '/v1/pay' && req.method === 'POST') {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const refuseCode = typeof refuseHeader === 'string' ? refuseHeader : fault.refuseCode;
    if (refuseCode) {
      const record = { status: 'FAILED', errorCode: refuseCode, message: `Refused: ${refuseCode}` };
      if (body.ref) payments.set(body.ref, record);
      return sendJson(res, 422, record);
    }
    if (body.ref && payments.has(body.ref)) {
      return sendJson(res, 200, payments.get(body.ref));
    }
    const record = {
      status: 'PAID',
      billerRef: `ELEC-${Date.now()}`,
      amountEgp: body.amountEgp,
      message: 'Confirmed by ElectroCo v1',
    };
    if (body.ref) payments.set(body.ref, record);
    return sendJson(res, 200, record);
  }

  if (url.pathname.startsWith('/v1/status/') && req.method === 'GET') {
    const ref = decodeURIComponent(url.pathname.slice('/v1/status/'.length));
    const found = payments.get(ref);
    return sendJson(res, 200, found ?? { status: 'UNKNOWN', message: 'Not found' });
  }

  return sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, () => {
  console.log(`ElectroCo mock v1 listening on :${PORT}`);
});
