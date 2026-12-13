const { chromium } = require(process.argv[2]);
(async () => {
  const b = await chromium.launch({ executablePath: process.env.PW_EXE });
  const p = await (await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  const t0 = Date.now();
  await p.goto((process.argv[3] || 'https://trace.42studio.fit') + '/?debug'); // test hooks exist only in dev builds or with ?debug
  await p.waitForSelector('[aria-roledescription="interactive price chart"]', { timeout: 20000 });
  const chartMs = Date.now() - t0;
  await p.waitForTimeout(5000);
  await p.screenshot({ path: require('os').tmpdir() + '/trace-mob.png' });
  const overflowX = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  console.log(JSON.stringify({ chartMs, overflowX, errs }));
  await b.close();
})();
