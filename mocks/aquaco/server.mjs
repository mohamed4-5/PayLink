import http from 'node:http';

const PORT = Number(process.env.PORT ?? 4002);
const DEFAULT_DELAY_MS = Number(process.env.MOCK_DELAY_MS ?? 2500);

const payments = new Map();
let fault = { delayMs: DEFAULT_DELAY_MS, refuseCode: null, outage: false };

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function tag(xml, name) {
  const match = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml);
  return match?.[1]?.trim() ?? '';
}

function sendXml(res, status, xml) {
  res.writeHead(status, { 'content-type': 'text/xml; charset=utf-8' });
  res.end(xml);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function billDueForAccount(account) {
  return account === 'W-500' ? 50000n : 20000n; // 200.00 EGP default
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const delayHeader = Number(req.headers['x-mock-delay-ms'] ?? '');
  const refuseHeader = req.headers['x-mock-refuse-code'];
  const outageHeader = req.headers['x-mock-outage'] === 'true';

  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ status: 'ok', biller: 'AQUACO', protocol: 'SOAP_XML' }));
  }

  if (url.pathname === '/_admin/fault' && req.method === 'POST') {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    fault = {
      delayMs: body.delayMs !== undefined ? Number(body.delayMs) : DEFAULT_DELAY_MS,
      refuseCode: body.refuseCode ?? null,
      outage: Boolean(body.outage),
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, fault }));
  }

  if (url.pathname === '/soap' && req.method === 'POST') {
    const xml = await readBody(req);
    const delay = Number.isFinite(delayHeader) && delayHeader >= 0 ? delayHeader : fault.delayMs;
    if (delay > 0) await sleep(delay);

    if (outageHeader || fault.outage) {
      return sendXml(
        res,
        503,
        `<soap:Envelope><soap:Body><soap:Fault><faultcode>AQ_OUTAGE</faultcode><faultstring>Service unavailable</faultstring></soap:Fault></soap:Body></soap:Envelope>`,
      );
    }

    if (xml.includes('<WaterInquiry>')) {
      const acct = tag(xml, 'waterAccount');
      const due = billDueForAccount(acct);
      return sendXml(
        res,
        200,
        `<soap:Envelope><soap:Body><WaterInquiryResponse><waterAccount>${acct}</waterAccount><duePiasters>${due.toString()}</duePiasters></WaterInquiryResponse></soap:Body></soap:Envelope>`,
      );
    }

    if (xml.includes('<WaterPayment>')) {
      const ref = tag(xml, 'txRef');
      const acct = tag(xml, 'waterAccount');
      const sum = BigInt(tag(xml, 'sumPiasters') || '0');
      const due = billDueForAccount(acct);
      const refuseCode = typeof refuseHeader === 'string' ? refuseHeader : fault.refuseCode;

      if (refuseCode) {
        payments.set(ref, { state: 'FAILED', errCode: refuseCode, desc: `AquaCo refused: ${refuseCode}` });
        return sendXml(
          res,
          422,
          `<soap:Envelope><soap:Body><WaterPaymentResponse><resultCode>DECLINED</resultCode><errCode>${refuseCode}</errCode><desc>AquaCo refused: ${refuseCode}</desc></WaterPaymentResponse></soap:Body></soap:Envelope>`,
        );
      }

      if (sum > due) {
        payments.set(ref, { state: 'FAILED', errCode: 'AQ_EXACT_AMOUNT_EXCEEDED', desc: 'Payment exceeds bill amount' });
        return sendXml(
          res,
          422,
          `<soap:Envelope><soap:Body><WaterPaymentResponse><resultCode>DECLINED</resultCode><errCode>AQ_EXACT_AMOUNT_EXCEEDED</errCode><desc>Payment exceeds bill amount</desc></WaterPaymentResponse></soap:Body></soap:Envelope>`,
        );
      }

      const existing = payments.get(ref);
      if (existing && existing.state === 'PAID') {
        return sendXml(
          res,
          200,
          `<soap:Envelope><soap:Body><WaterPaymentResponse><resultCode>OK</resultCode><receiptNo>${existing.receiptNo}</receiptNo><desc>Already settled</desc></WaterPaymentResponse></soap:Body></soap:Envelope>`,
        );
      }

      const receiptNo = `AQUA-${Date.now()}`;
      payments.set(ref, { state: 'PAID', receiptNo });
      return sendXml(
        res,
        200,
        `<soap:Envelope><soap:Body><WaterPaymentResponse><resultCode>OK</resultCode><receiptNo>${receiptNo}</receiptNo><desc>Water bill paid</desc></WaterPaymentResponse></soap:Body></soap:Envelope>`,
      );
    }

    if (xml.includes('<WaterStatus>')) {
      const ref = tag(xml, 'txRef');
      const rec = payments.get(ref);
      if (!rec) {
        return sendXml(
          res,
          200,
          `<soap:Envelope><soap:Body><WaterStatusResponse><state>UNKNOWN</state><desc>Not found</desc></WaterStatusResponse></soap:Body></soap:Envelope>`,
        );
      }
      return sendXml(
        res,
        200,
        `<soap:Envelope><soap:Body><WaterStatusResponse><state>${rec.state}</state><receiptNo>${rec.receiptNo ?? ''}</receiptNo><errCode>${rec.errCode ?? ''}</errCode><desc>${rec.desc ?? ''}</desc></WaterStatusResponse></soap:Body></soap:Envelope>`,
      );
    }
  }

  return sendXml(res, 404, `<soap:Envelope><soap:Body><soap:Fault><faultcode>NOT_FOUND</faultcode></soap:Fault></soap:Body></soap:Envelope>`);
});

server.listen(PORT, () => {
  console.log(`AquaCo SOAP mock listening on :${PORT}`);
});
