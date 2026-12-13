// Older history is prepended (every bar index shifts): the person's drawing and Trace's marks must stay on the same
// candles. Run on the synthetic DEMO/USD series (free history) and on whatever series opens first.
const { chromium } = require(process.argv[2]);
const BASE = process.argv[3] || 'http://localhost:3300';
(async () => {
  const b = await chromium.launch({ executablePath: process.env.PW_EXE });
  const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  p.on('console', (m) => m.type() === 'error' && errs.push('console: ' + m.text()));
  await p.goto(BASE + '/?debug'); // test hooks exist only in dev builds or with ?debug
  await p.waitForFunction(() => (window.__traceBars?.() ?? []).length > 50, null, { timeout: 30000 });
  await p.waitForTimeout(1200);
  const out = { runs: [] };
  for (const symbol of [null, 'DEMO/USD']) {
    if (symbol) {
      // Switch series through the instrument picker's keyboard-free path: the store.
      const ok = await p.evaluate((sym) => window.__traceSwitch(sym), symbol);
      if (!ok) {
        out.runs.push({ symbol, skipped: 'no switch hook' });
        continue;
      }
      await p.waitForTimeout(2500);
    }
    await p.getByRole('button', { name: 'Pen: draw freely' }).click();
    const ov = await p.locator('div.absolute.inset-0.z-10').first().boundingBox();
    await p.mouse.move(ov.x + ov.width * 0.3, ov.y + ov.height * 0.5);
    await p.mouse.down();
    for (let i = 1; i <= 20; i++) await p.mouse.move(ov.x + ov.width * 0.3 + i * 8, ov.y + ov.height * 0.5 - i * 3, { steps: 2 });
    await p.mouse.up();
    await p.keyboard.press('Escape');
    const bars0 = await p.evaluate(() => window.__traceBars());
    const n0 = bars0.length;
    await p.evaluate((d) => window.__traceShowDrawings(d), [{ kind: 'circle', barId: bars0[n0 - 40].id, toBarId: bars0[n0 - 35].id, price: null, label: 'Ring', tone: 'bull' }]);
    await p.waitForTimeout(2000);
    const before = await p.evaluate(() => window.__traceResolved());
    const said0 = await p.evaluate(() => window.__traceDescribeUser().filter((l) => l.startsWith('The person drew')));
    let n1 = n0;
    for (let k = 0; k < 3 && n1 === n0; k++) {
      await p.evaluate(() => window.__traceLoadOlder());
      await p.waitForTimeout(1500);
      n1 = (await p.evaluate(() => window.__traceBars())).length;
    }
    const after = await p.evaluate(() => window.__traceResolved());
    const said1 = await p.evaluate(() => window.__traceDescribeUser().filter((l) => l.startsWith('The person drew')));
    out.runs.push({ symbol: symbol ?? 'first', barsBefore: n0, barsAfter: n1, before, after, same: JSON.stringify(before) === JSON.stringify(after), describedSame: JSON.stringify(said0) === JSON.stringify(said1), said0 });
  }
  out.errs = errs;
  console.log(JSON.stringify(out, null, 1));
  await b.close();
})().catch((e) => {
  console.error('FAILED', e);
  process.exit(1);
});
