// NFR2 load test: sends RATE payments per second for DURATION seconds against
// ElectroCo (mock) and reports throughput, latency percentiles and correctness.
// Usage: RATE=100 DURATION=60 ACCOUNTS=100 node scripts/load-test.mjs
// It raises the velocity limit for the run (100 accounts paying 1/s would
// otherwise be blocked by the 5-per-minute rule) and restores it afterwards.
const API = process.env.API_URL ?? 'http://localhost:3000';
const RATE = Number(process.env.RATE ?? 100);
const DURATION = Number(process.env.DURATION ?? 60);
const ACCOUNTS = Number(process.env.ACCOUNTS ?? 100);
const ADMIN_PHONE = process.env.ADMIN_PHONE ?? '+201000000001';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'Admin-Pass-2026';

async function call(method, path, token, body, headers = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const pct = (arr, p) => arr[Math.min(arr.length - 1, Math.floor((p / 100) * arr.length))];

async function main() {
  const admin = (await call('POST', '/auth/login', null, { phone: ADMIN_PHONE, password: ADMIN_PASSWORD })).body.access_token;
  const config = (await call('GET', '/admin/config', admin)).body;
  const limits = config.find((c) => c.key === 'limits').value;
  await call('PUT', '/admin/config/limits', admin, { ...limits, velocityMaxPayments: 100000 });

  console.log(`Creating ${ACCOUNTS} funded customers...`);
  const run = Date.now().toString().slice(-6);
  const tokens = [];
  for (let i = 0; i < ACCOUNTS; i += 10) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(10, ACCOUNTS - i) }, async (_, j) => {
        const reg = await call('POST', '/auth/register', null, {
          name: 'Load Test',
          phone: `+2015${run}${String(i + j).padStart(4, '0')}`,
          password: 'Load-Test-2026',
        });
        const token = reg.body.access_token;
        await call('POST', '/topups', token, { method: 'CARD', amountPiasters: '500000', cardNumber: '4111111111111111' });
        return token;
      }),
    );
    tokens.push(...batch);
  }

  console.log(`Sending ${RATE} payments/s for ${DURATION}s...`);
  const latencies = [];
  const statuses = {};
  const inflight = [];
  const start = Date.now();
  let sent = 0;
  for (let second = 0; second < DURATION; second += 1) {
    const tickStart = Date.now();
    for (let k = 0; k < RATE; k += 1) {
      const token = tokens[sent % tokens.length];
      const key = `load-${run}-${sent}`;
      sent += 1;
      const t0 = performance.now();
      inflight.push(
        call('POST', '/payments', token, {
          billerCode: 'ELECTRO_CO',
          serviceCode: 'ELEC_BILL',
          amountPiasters: '500',
          billFields: { meterNumber: '12345678' },
        }, { 'idempotency-key': key })
          .then((r) => {
            latencies.push(performance.now() - t0);
            const s = r.body?.payment?.state ?? `HTTP_${r.status}`;
            statuses[s] = (statuses[s] ?? 0) + 1;
          })
          .catch(() => {
            statuses.ERROR = (statuses.ERROR ?? 0) + 1;
          }),
      );
      await new Promise((r) => setTimeout(r, Math.max(0, 1000 / RATE - 0.5)));
    }
    const lag = 1000 - (Date.now() - tickStart);
    if (lag > 0) await new Promise((r) => setTimeout(r, lag));
  }
  await Promise.all(inflight);
  const elapsed = (Date.now() - start) / 1000;
  await call('PUT', '/admin/config/limits', admin, limits);

  latencies.sort((a, b) => a - b);
  const completed = statuses.COMPLETED ?? 0;
  const report = {
    target: `${RATE}/s for ${DURATION}s`,
    sent,
    elapsedSeconds: Number(elapsed.toFixed(1)),
    completedPerSecond: Number((completed / elapsed).toFixed(1)),
    statuses,
    latencyMs: {
      p50: Math.round(pct(latencies, 50)),
      p95: Math.round(pct(latencies, 95)),
      p99: Math.round(pct(latencies, 99)),
      max: Math.round(latencies[latencies.length - 1]),
    },
  };
  console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
