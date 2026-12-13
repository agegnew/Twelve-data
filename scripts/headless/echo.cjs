const { chromium } = require(process.argv[2]);
(async () => {
  const b = await chromium.launch({ executablePath: process.env.PW_EXE });
  const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.goto((process.argv[3] || 'http://localhost:3300') + '/?debug'); // test hooks exist only in dev builds or with ?debug
  await p.waitForFunction(() => (window.__traceBars?.() ?? []).length > 50, null, { timeout: 30000 });
  await p.waitForTimeout(1500);
  await p.getByRole('button', { name: 'Find echoes' }).click();
  await p.waitForTimeout(1500);
  await p.screenshot({ path: require('os').tmpdir() + '/trace-echo.png', clip: { x: 60, y: 60, width: 960, height: 800 } });
  console.log(JSON.stringify({ errs }));
  await b.close();
})();
