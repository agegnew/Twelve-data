// Voice bar shows a pen; tapping it turns the pen on, a stroke draws, and the bar invites talking about the drawing.
const { chromium } = require(process.argv[2]);
const BASE = process.argv[3] || 'http://localhost:3300';
(async () => {
  const b = await chromium.launch({ executablePath: process.env.PW_EXE });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  // Pretend an AI key is configured (the voice bar only appears then). Nothing is sent to any provider.
  await p.route('**/api/v1/ai/settings', (r) =>
    r.request().method() === 'GET'
      ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ requestId: 'req_test', settings: { provider: 'anthropic', model: 'test-model', keySource: 'own', keyHint: '…test', serverProviders: [], updatedAt: null } }) })
      : r.continue(),
  );
  await p.goto(BASE + '/?debug'); // test hooks exist only in dev builds or with ?debug
  await p.waitForFunction(() => (window.__traceBars?.() ?? []).length > 50, null, { timeout: 30000 });
  await p.waitForTimeout(1500);
  const out = {};
  await p.getByRole('button', { name: 'Talk to Trace' }).last().click();
  await p.waitForTimeout(800);
  const bar = p.locator('[aria-label="Voice mode"]');
  out.voiceBar = await bar.count();
  const pen = bar.getByRole('button', { name: 'Draw on the chart' });
  out.penInBar = await pen.count();
  // Voice may start listening by itself; put it in the idle state the person sees after a stop.
  const stop = bar.getByRole('button', { name: 'Stop', exact: true });
  if (await stop.count()) await stop.click();
  await pen.click();
  out.pressed = await bar.getByRole('button', { name: 'Stop drawing' }).getAttribute('aria-pressed');
  out.hintWhilePen = (await bar.innerText()).split('\n').filter((l) => /Draw on the chart, then talk/.test(l));
  const ov = await p.locator('div.absolute.inset-0.z-10').first().boundingBox();
  await p.mouse.move(ov.x + ov.width * 0.4, ov.y + ov.height * 0.5);
  await p.mouse.down();
  for (let i = 1; i <= 15; i++) await p.mouse.move(ov.x + ov.width * 0.4 + i * 10, ov.y + ov.height * 0.5 - i * 4, { steps: 2 });
  await p.mouse.up();
  await p.waitForTimeout(400);
  out.drawn = await p.evaluate(() => window.__traceResolved()?.user ?? []);
  out.status = (await bar.innerText()).split('\n').slice(0, 3);
  await bar.getByRole('button', { name: 'Stop drawing' }).click();
  out.penOffAfterSecondTap = await bar.getByRole('button', { name: 'Draw on the chart' }).count();
  await p.screenshot({ path: require('os').tmpdir() + '/trace-voice.png', clip: { x: 1020, y: 560, width: 420, height: 340 } });
  out.errs = errs;
  console.log(JSON.stringify(out, null, 1));
  await b.close();
})().catch((e) => {
  console.error('FAILED', e.message);
  process.exit(1);
});
