#!/usr/bin/env node
// Post-deploy smoke test. Usage: node scripts/smoke.mjs [baseUrl]   (default https://trace.42studio.fit)
// Read-only except for one anonymous session, a bogus-key AI test call (must be rejected) and nothing else.
// Exit code 0 only if every required check passes. Optional checks (features that may be disabled) only warn.

const base = (process.argv[2] ?? 'https://trace.42studio.fit').replace(/\/+$/, '');
const results = [];
let cookie = '';
let csrf = '';

function record(name, ok, detail, optional = false) {
  results.push({ name, ok, detail, optional });
  const mark = ok ? 'PASS' : optional ? 'WARN' : 'FAIL';
  console.log(`${mark.padEnd(4)}  ${name}${detail ? `  ·  ${detail}` : ''}`);
}

async function http(path, init = {}) {
  const headers = { ...(init.headers ?? {}) };
  if (cookie) headers.cookie = cookie;
  const t0 = performance.now();
  const res = await fetch(base + path, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
  const ms = Math.round(performance.now() - t0);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  return { res, text, json, ms };
}

async function check(name, fn, optional = false) {
  try {
    const detail = await fn();
    record(name, true, detail, optional);
  } catch (err) {
    record(name, false, err instanceof Error ? err.message : String(err), optional);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

await check('GET /healthz', async () => {
  const { res, ms } = await http('/healthz');
  assert(res.status === 200, `status ${res.status}`);
  return `${ms} ms`;
});

await check('GET /readyz', async () => {
  const { res, json, ms } = await http('/readyz');
  assert(res.status === 200 && json?.status === 'ok', `status ${res.status}`);
  return `version ${json.version} · ${ms} ms`;
});

await check('GET / serves the app', async () => {
  const { res, text } = await http('/');
  assert(res.status === 200 && text.includes('<div id="root"'), `status ${res.status}`);
  const asset = text.match(/\/assets\/[^"]+\.js/)?.[0];
  assert(asset, 'no script asset referenced');
  const a = await http(asset);
  assert(a.res.status === 200 && (a.res.headers.get('content-type') ?? '').includes('javascript'), `asset ${asset} -> ${a.res.status}`);
  return asset;
});

await check('POST /api/v1/session', async () => {
  const { res, json } = await http('/api/v1/session', { method: 'POST', headers: { origin: base } });
  assert(res.status === 200 || res.status === 201, `status ${res.status}`);
  const set = res.headers.get('set-cookie') ?? '';
  cookie = set.split(';')[0];
  csrf = json?.csrfToken ?? '';
  assert(cookie.startsWith('trace_session=') && csrf, 'no session cookie or CSRF token');
  return 'cookie + CSRF issued';
});

let seriesKey = '';
await check('GET /api/v1/instruments', async () => {
  const { res, json } = await http('/api/v1/instruments');
  assert(res.status === 200, `status ${res.status}`);
  const options = (json.items ?? []).flatMap((i) => i.seriesOptions ?? []);
  assert(options.length > 0, 'no series offered');
  seriesKey = (options.find((o) => o.provider === 'twelve_data') ?? options[0]).seriesKey;
  return `${json.items.length} instruments · using ${seriesKey}`;
});

await check('GET /api/v1/series', async () => {
  const { res, json, ms } = await http(`/api/v1/series?seriesKey=${encodeURIComponent(seriesKey)}&limit=500`);
  assert(res.status === 200, `status ${res.status}`);
  assert(Array.isArray(json.bars) && json.bars.length > 0, 'no bars');
  return `${json.bars.length} bars · revision ${json.dataRevision} · ${ms} ms`;
});

await check('WebSocket /api/v1/stream (wss upgrade + hello)', async () => {
  const url = base.replace(/^http/, 'ws') + '/api/v1/stream';
  // The 'ws' package (a dependency of @fastify/websocket) lets us send the session cookie on the upgrade.
  const { default: WS } = await import('ws');
  const ws = new WS(url, { headers: { cookie, origin: base } });
  const first = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no message within 10 s')), 10_000);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ protocolVersion: 1, type: 'subscribe', requestId: 'req_smoke_1', payload: { seriesKeys: [seriesKey] } }));
    });
    ws.addEventListener('message', (ev) => {
      clearTimeout(timer);
      resolve(String(ev.data));
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('socket error'));
    });
  });
  ws.close();
  const msg = JSON.parse(first);
  return `first message type ${msg.type}`;
});

await check('GET /api/v1/agent/chart (text)', async () => {
  const { res, text, ms } = await http(`/api/v1/agent/chart?seriesKey=${encodeURIComponent(seriesKey)}&bars=100&format=text`);
  assert(res.status === 200, `status ${res.status}`);
  assert(text.length > 40, 'summary too short');
  return `${text.split('\n')[0]} · ${ms} ms`;
});

await check('GET /api/v1/agent/chart (json, CORS)', async () => {
  const { res, json } = await http(`/api/v1/agent/chart?seriesKey=${encodeURIComponent(seriesKey)}&bars=50&indicators=sma:20,rsi:14`);
  assert(res.status === 200, `status ${res.status}`);
  assert(res.headers.get('access-control-allow-origin') === '*', 'missing CORS *');
  assert(Array.isArray(json.bars) && json.facts && typeof json.contentHash === 'string', 'unexpected shape');
  return `${json.bars.length} bars · ${json.facts.ledger?.length ?? 0} facts`;
});

await check('GET /llms.txt', async () => {
  const { res, text } = await http('/llms.txt');
  assert(res.status === 200 && (res.headers.get('content-type') ?? '').startsWith('text/plain'), `status ${res.status}`);
  assert(text.includes('/mcp'), 'no MCP line');
  return `${text.length} chars`;
});

await check('POST /mcp initialize + tools/list', async () => {
  const rpc = (body) => http('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) });
  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'trace-smoke', version: '1' } } });
  assert(init.res.status === 200 && init.json?.result?.serverInfo, `initialize -> ${init.res.status}`);
  const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = (list.json?.result?.tools ?? []).map((t) => t.name);
  assert(names.includes('describe_chart'), `tools: ${names.join(',')}`);
  return names.join(', ');
});

await check('AI test rejects a bogus key without echoing it', async () => {
  const bogus = 'trace-smoke-invalid-key-0000000000';
  const { res, json, text } = await http('/api/v1/ai/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base, 'x-csrf-token': csrf },
    body: JSON.stringify({ provider: 'gemini', model: 'gemini-3.5-flash-lite', keySource: 'own', apiKey: bogus }),
  });
  assert(!text.includes(bogus), 'response echoes the key');
  const rejected = (res.status === 200 && json?.ok === false) || (res.status === 422 && ['AI_KEY_REJECTED', 'AI_PROVIDER_ERROR'].includes(json?.error?.code));
  assert(rejected, `status ${res.status} ${json?.error?.code ?? ''}`);
  return json?.message ?? json?.error?.message ?? `status ${res.status}`;
});

await check('GET /api/v1/ai/settings never returns a key', async () => {
  const { res, json } = await http('/api/v1/ai/settings');
  assert(res.status === 200, `status ${res.status}`);
  assert(!('apiKey' in (json.settings ?? {})), 'apiKey field present');
  return `provider ${json.settings.provider ?? 'none'} · key source ${json.settings.keySource}`;
});

await check('GET /settings route serves the app (SPA fallback)', async () => {
  const { res, text } = await http('/settings');
  assert(res.status === 200 && text.includes('<div id="root"'), `status ${res.status}`);
  return 'ok';
});

const failed = results.filter((r) => !r.ok && !r.optional);
console.log(`\n${results.length - failed.length}/${results.length} checks passed against ${base}`);
process.exit(failed.length ? 1 : 0);
