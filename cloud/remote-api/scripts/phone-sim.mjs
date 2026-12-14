function parseArgs(argv) {
  const opts = { name: 'Phone Sim' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--api' && argv[i + 1]) {
      opts.api = argv[++i];
    } else if (arg === '--pair' && argv[i + 1]) {
      opts.pair = argv[++i];
    } else if (arg === '--name' && argv[i + 1]) {
      opts.name = argv[++i];
    }
  }
  return opts;
}

function extractPairing(input) {
  const hashMarker = '#pair=';
  const idx = input.indexOf(hashMarker);
  return idx >= 0 ? input.slice(idx + hashMarker.length) : input;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.api || !opts.pair) {
  console.error('Usage: node scripts/phone-sim.mjs --api <url> --pair <pairUrl|sid.token> [--name <deviceName>]');
  process.exit(2);
}

const baseUrl = opts.api.replace(/\/+$/, '');
const pairing = extractPairing(opts.pair);
const origin = 'https://remote.ems.church';

async function api(method, path, { bearer, body } = {}) {
  const headers = { Origin: origin };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'error',
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const pairRes = await api('POST', '/v1/pair', {
  body: { pairing, deviceName: opts.name },
});
if (pairRes.status !== 201) {
  console.error(`Pair failed: HTTP ${pairRes.status} (${pairRes.json.error || 'unknown'})`);
  process.exit(1);
}

const { sessionId, deviceId, deviceSecret, pollIntervalMs } = pairRes.json;
console.log(`Paired as pending; polling every ${pollIntervalMs || 2000}ms`);

const deadline = Date.now() + 3 * 60 * 1000;
let status = pairRes.json.status;
while (status === 'pending') {
  if (Date.now() >= deadline) {
    console.error('Timed out waiting for approval.');
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, pollIntervalMs || 2000));
  const stRes = await api('GET', `/v1/sessions/${sessionId}/devices/${deviceId}`, {
    bearer: deviceSecret,
  });
  if (stRes.status !== 200) {
    console.error(`Status poll failed: HTTP ${stRes.status} (${stRes.json.error || 'unknown'})`);
    process.exit(1);
  }
  status = stRes.json.status;
  console.log(`Status: ${status}`);
}

if (status !== 'approved') {
  console.error(`Device was not approved (status=${status}).`);
  process.exit(1);
}

const credRes = await api('POST', `/v1/sessions/${sessionId}/credentials`, {
  bearer: deviceSecret,
  body: { deviceId },
});
if (credRes.status !== 200) {
  console.error(`Credentials failed: HTTP ${credRes.status} (${credRes.json.error || 'unknown'})`);
  process.exit(1);
}

console.log(`Approved! room=${credRes.json.room} expiresAt=${new Date(credRes.json.expiresAt).toISOString()}`);
