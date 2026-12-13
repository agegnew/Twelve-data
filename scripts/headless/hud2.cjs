const { chromium } = require(process.argv[2]);
(async () => {
  const b = await chromium.launch({ executablePath: process.env.PW_EXE });
  const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.goto((process.argv[3] || 'http://localhost:3300') + '/?debug'); // test hooks exist only in dev builds or with ?debug
  await p.waitForTimeout(6000);
  await p.keyboard.press('p');
  await p.waitForTimeout(Number(process.argv[4] || 12000));
  const hud = await p.locator('section[aria-label="Speed measurements"]').innerText();
  const ex = await p.evaluate(() => window.__traceExchangeLatency());
  await p.screenshot({ path: require('os').tmpdir() + '/trace-hud2.png' });
  console.log(JSON.stringify({ hud: hud.split('\n').slice(0, 16), ex, errs }, null, 1));
  await b.close();
})();
