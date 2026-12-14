import assert from 'node:assert/strict';

const baseUrl = (process.argv[2] || 'https://remote-api.ems.church').replace(/\/+$/, '');

async function api(method, path, { bearer, body } = {}) {
  const headers = {};
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'error',
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  return { status: res.status, json };
}

function summarizeIceServers(iceServers) {
  if (!Array.isArray(iceServers)) {
    return { count: 0, schemes: [], hasTurn: false };
  }
  const schemes = new Set();
  for (const entry of iceServers) {
    const urls = Array.isArray(entry?.urls)
      ? entry.urls
      : typeof entry?.urls === 'string'
        ? [entry.urls]
        : [];
    for (const u of urls) {
      const idx = typeof u === 'string' ? u.indexOf(':') : -1;
      if (idx > 0) {
        schemes.add(u.slice(0, idx).toLowerCase());
      }
    }
  }
  const hasTurn = schemes.has('turn') || schemes.has('turns');
  return { count: iceServers.length, schemes: Array.from(schemes).sort(), hasTurn };
}

function waitFirstFrame(wsUrl, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { ws.close(); } catch {}
        reject(new Error('Timed out waiting for Metered welcome frame'));
      }
    }, timeoutMs);

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };

    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        finish(resolve, { ws, msg });
      } catch {
        try { ws.close(); } catch {}
        finish(reject, new Error('Invalid JSON frame from Metered'));
      }
    });

    ws.addEventListener('error', () => {
      try { ws.close(); } catch {}
      finish(reject, new Error('WebSocket error connecting to Metered'));
    });

    ws.addEventListener('close', (event) => {
      finish(reject, new Error(`WebSocket closed before welcome (code=${event.code})`));
    });
  });
}

async function main() {
  let sessionId = null;
  let hostSecret = null;
  let ws = null;

  try {
    const sessRes = await api('POST', '/v1/sessions');
    assert.equal(sessRes.status, 201, `create session returned HTTP ${sessRes.status}`);
    sessionId = sessRes.json?.sessionId;
    hostSecret = sessRes.json?.hostSecret;
    assert.ok(sessionId && hostSecret, 'missing sessionId or hostSecret');

    const credRes = await api('POST', `/v1/sessions/${sessionId}/credentials`, {
      bearer: hostSecret,
      body: {},
    });
    assert.equal(credRes.status, 200, `credentials returned HTTP ${credRes.status} (${credRes.json?.error || 'unknown'})`);
    const { token, selfId } = credRes.json || {};
    assert.ok(token && selfId, 'missing minted token or selfId');

    const result = await waitFirstFrame(`wss://rms.metered.ca/v1?token=${encodeURIComponent(token)}`);
    ws = result.ws;
    const msg = result.msg;

    if (msg?.type === 'error') {
      console.error(`FAIL: Metered returned error frame (code=${msg.code || 'unknown'}, message=${msg.message || 'none'})`);
      process.exitCode = 1;
      return;
    }

    assert.equal(msg?.type, 'welcome', `unexpected first frame type=${msg?.type}`);
    assert.equal(msg?.peerId, selfId, 'welcome peerId mismatch');
    assert.ok(
      Number.isFinite(msg?.serverTime) && Number.isFinite(msg?.expiresAt) && msg.expiresAt > msg.serverTime,
      'welcome expiresAt invalid or expired',
    );

    const ice = summarizeIceServers(msg?.metadata?.iceServers);
    console.log(
      `PASS: Metered welcome accepted token (iceServers=${ice.count}, schemes=${ice.schemes.join(',') || 'none'}, turnAutoInject=${ice.hasTurn ? 'yes' : 'no'})`,
    );
  } catch (err) {
    console.error(`FAIL: ${err.message}`);
    process.exitCode = 1;
  } finally {
    if (ws) {
      try { ws.close(); } catch {}
    }
    if (sessionId && hostSecret) {
      await api('DELETE', `/v1/sessions/${sessionId}`, { bearer: hostSecret }).catch(() => {});
    }
  }
}

await main();
