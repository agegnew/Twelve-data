// Builds @trace/chart for use without a bundler or TypeScript: an ES module (import { createChart } from
// './trace-chart.js') and a classic script (<script src="trace-chart.iife.js"> → window.TraceChart), plus the
// vanilla example as index.html. Usage: node packages/chart/build.mjs [outDir]  (default packages/chart/dist)
import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(process.argv[2] ?? join(here, 'dist'));
mkdirSync(out, { recursive: true });

const common = {
  entryPoints: [join(here, 'src/index.ts')],
  bundle: true,
  minify: true,
  sourcemap: true,
  target: 'es2020',
  legalComments: 'none',
  logLevel: 'warning',
};
await build({ ...common, format: 'esm', outfile: join(out, 'trace-chart.js') });
await build({ ...common, format: 'iife', globalName: 'TraceChart', outfile: join(out, 'trace-chart.iife.js') });
copyFileSync(join(here, 'examples/vanilla.html'), join(out, 'index.html'));
console.log(`@trace/chart → ${out} (trace-chart.js, trace-chart.iife.js, index.html)`);
