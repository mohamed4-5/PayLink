import http from 'node:http';

const PORT = Number(process.env.PORT ?? 4003);
const payments = new Map();
let fault = {
  delayMs: 0,
  refuseCode: null,
  outage: false,
  callbackDelayMs: 500,
  callbackStatus: 'PAID',
  duplicateCallback: false,
};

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

async function sendCallback(callbackUrl, payload) {
  try {
    await fetch(callbackUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.warn(`TopUpNet callback failed for ${payload.reference}: ${err.message}`);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const outageHeader = req.headers['x-mock-outage'] === 'true';

  if (url.pathname === '/health') {
    return sendJson(res, 200, { status: 'ok', biller: 'TOPUPNET', mode: 'ASYNC' });
  }

  if (url.pathname === '/_admin/fault' && req.method === 'POST') {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    fault = { ...fault, ...body };
    return sendJson(res, 200, { ok: true, fault });
  }

  if (fault.delayMs > 0) await sleep(fault.delayMs);
  if (outageHeader || fault.outage) {
    return sendJson(res, 503, { status: 'ERROR', errorCode: 'OUTAGE', message: 'TopUpNet outage' });
  }

  if (url.pathname === '/v1/topup/quote' && req.method === 'POST') {
    return sendJson(res, 200, { amountPiasters: '5000' });
  }

  if (url.pathname === '/v1/topup' && req.method === 'POST') {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const billerReference = `TOP-${Date.now()}`;
    const finalStatus = fault.refuseCode ? 'FAILED' : fault.callbackStatus;
    const record = {
      status: finalStatus,
      billerReference,
      errorCode: fault.refuseCode ?? undefined,
      message: fault.refuseCode ? `Refused: ${fault.refuseCode}` : 'Top-up completed',
    };
    if (body.reference) payments.set(body.reference, record);

    if (body.callbackUrl && body.reference) {
      const payload = { reference: body.reference, ...record };
      setTimeout(async () => {
        await sendCallback(body.callbackUrl, payload);
        if (fault.duplicateCallback) {
          await sleep(100);
          await sendCallback(body.callbackUrl, payload);
        }
      }, fault.callbackDelayMs);
    }

    return sendJson(res, 202, {
      status: 'ACCEPTED',
      billerReference,
      message: 'Accepted for asynchronous top-up processing',
    });
  }

  if (url.pathname.startsWith('/v1/topup/') && req.method === 'GET') {
    const ref = decodeURIComponent(url.pathname.slice('/v1/topup/'.length));
    const found = payments.get(ref);
    return sendJson(res, 200, found ?? { status: 'UNKNOWN', message: 'Not found' });
  }

  return sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, () => {
  console.log(`TopUpNet async mock listening on :${PORT}`);
});
