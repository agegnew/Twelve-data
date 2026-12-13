// End-to-end: drawings stay on their candles through history loads and reloads; the AI context names the view and
// the newest drawing; echoes; Agent Pen (link, publish, agent draw/control through MCP); no page errors.
const { chromium } = require(process.argv[2]);
const BASE = process.argv[3] || 'http://localhost:3300';
(async () => {
  const b = await chromium.launch({ executablePath: process.env.PW_EXE });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  p.on('console', (m) => m.type() === 'error' && errs.push('console: ' + m.text()));
  const out = {};
  await p.goto(BASE + '/?debug'); // test hooks exist only in dev builds or with ?debug
  await p.waitForFunction(() => (window.__traceBars?.() ?? []).length > 50, null, { timeout: 30000 });
  await p.waitForTimeout(1500);

  // 1. Draw a freehand ring and add an AI circle on known candles.
  await p.getByRole('button', { name: 'Pen: draw freely' }).click();
  const ov = await p.locator('div.absolute.inset-0.z-10').first().boundingBox();
  const ring = [];
  for (let i = 0; i <= 36; i++) {
    const a = (i / 36) * 2 * Math.PI * 0.95;
    ring.push([ov.width * 0.55 + 60 * Math.cos(a), ov.height * 0.45 + 45 * Math.sin(a)]);
  }
  await p.mouse.move(ov.x + ring[0][0], ov.y + ring[0][1]);
  await p.mouse.down();
  for (const [x, y] of ring.slice(1)) await p.mouse.move(ov.x + x, ov.y + y, { steps: 2 });
  await p.mouse.up();
  await p.keyboard.press('Escape');
  const bars0 = await p.evaluate(() => window.__traceBars());
  const n0 = bars0.length;
  await p.evaluate((d) => window.__traceShowDrawings(d), [{ kind: 'circle', barId: bars0[n0 - 30].id, toBarId: bars0[n0 - 20].id, price: null, label: 'Test ring', tone: 'bull' }]);
  await p.waitForTimeout(2500);
  out.before = await p.evaluate(() => window.__traceResolved());
  out.contextBefore = await p.evaluate(() => window.__traceDescribeUser());
  out.aiExpected = `circle:${bars0[n0 - 30].id}..${bars0[n0 - 20].id}`;

  // 2. Zoom far out (loads older history: every index shifts) and check nothing moved off its candle.
  const chartBox = await p.locator('[aria-roledescription="interactive price chart"]').first().boundingBox();
  await p.mouse.move(chartBox.x + chartBox.width / 2, chartBox.y + chartBox.height / 2);
  for (let i = 0; i < 25; i++) {
    await p.mouse.wheel(0, 400);
    await p.waitForTimeout(120);
  }
  await p.waitForTimeout(3000);
  const bars1 = await p.evaluate(() => window.__traceBars());
  out.barsBefore = n0;
  out.barsAfterZoom = bars1.length;
  out.afterZoom = await p.evaluate(() => window.__traceResolved());

  // 3. Reload: the drawing is stored by candle id, so it comes back on the same candle.
  await p.reload();
  await p.waitForFunction(() => (window.__traceBars?.() ?? []).length > 50, null, { timeout: 30000 });
  await p.waitForTimeout(2000);
  out.afterReload = await p.evaluate(() => window.__traceResolved());

  // 4. Echoes.
  const find = p.getByRole('button', { name: 'Find echoes' });
  if (await find.count()) {
    await find.click();
    await p.waitForTimeout(800);
    out.echoes = await p.locator('section[aria-label="Echoes"]').innerText();
  }

  // 5. Agent Pen: open the Agent tab, create a link, act as the agent over MCP.
  await p.getByRole('tab', { name: 'Agent' }).click();
  await p.getByRole('button', { name: 'Create private link' }).click();
  await p.waitForFunction(() => !!document.querySelector('section[aria-label="Agent Pen"] code'), null, { timeout: 10000 });
  const mcpUrl = await p.locator('section[aria-label="Agent Pen"] code').first().getAttribute('title');
  await p.waitForTimeout(2500); // first publish
  const rpc = async (name, args) => {
    const r = await fetch(mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'e2e-agent/1' }, body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name, arguments: args } }) });
    return r.json();
  };
  const view = await rpc('get_view', {});
  out.agentSees = view.result?.content?.[0]?.text?.slice(0, 600);
  out.agentVisibleBars = view.result?.structuredContent?.visibleBars?.length;
  const drew = await rpc('draw', { drawings: [{ kind: 'circle', bar: 'last-12', toBar: 'last-4', label: 'Agent ring', tone: 'bull' }, { kind: 'path', points: [{ bar: 'last', price: view.result.structuredContent.view.latest.close }, { bar: 'last+6', price: view.result.structuredContent.view.latest.high }], label: 'Agent path', tone: 'bull' }] });
  out.drawResult = drew.result?.content?.[0]?.text;
  const ctl = await rpc('control_chart', { actions: [{ kind: 'indicator', op: 'add', indicator: 'ema', period: 34 }, { kind: 'zoom', to: 'bars', bars: 80 }] });
  out.controlResult = ctl.result?.content?.[0]?.text;
  await p.waitForTimeout(3000);
  out.agentRows = await p.evaluate(() => [...document.querySelectorAll('section[aria-label="Agent activity"] li')].map((li) => li.textContent).slice(0, 4));
  const after = await rpc('get_view', {});
  out.agentSeesAfter = (after.result?.content?.[0]?.text ?? '').split('\n').filter((l) => /Indicators|Marks|Agent:|control_chart/.test(l)).slice(0, 6);
  out.resolvedAfterAgent = await p.evaluate(() => window.__traceResolved());
  await p.screenshot({ path: require('os').tmpdir() + '/trace-e2e-agent.png' });
  await p.getByRole('button', { name: 'End link' }).click();
  await p.waitForTimeout(500);
  const ended = await fetch(mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }) });
  out.afterEndStatus = ended.status;

  out.errs = errs;
  console.log(JSON.stringify(out, null, 1));
  await b.close();
})().catch((e) => {
  console.error('FAILED', e);
  process.exit(1);
});
