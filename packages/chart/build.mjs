// Builds @trace/chart for use without a bundler or TypeScript: an ES module (import { createChart } from
// './trace-chart.js') and a classic script (<script src="trace-chart.iife.js"> → window.TraceChart), plus the
// vanilla example as index.html. Usage: node packages/chart/build.mjs [outDir]  (default packages/chart/dist)
import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
// The example page served from a site with a strict Content-Security-Policy (script-src 'self') may not run inline
// scripts: its example code moves to example.js, and the code it shows is written into the page here.
const html = readFileSync(join(here, 'examples/vanilla.html'), 'utf8');
const m = html.match(/<script id="example">([\s\S]*?)<\/script>/);
if (!m) throw new Error('examples/vanilla.html: <script id="example"> not found');
const code = m[1];
const shown = code.trim().split('// Controls')[0].trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const page = html
  .replace(m[0], '<script src="example.js"></script>')
  .replace(/\s*<script>\s*document\.getElementById\('code'\)[\s\S]*?<\/script>/, '')
  .replace('<pre id="code"></pre>', `<pre id="code">${shown}</pre>`);
if (/<script>/.test(page)) throw new Error('index.html would still contain an inline script');
writeFileSync(join(out, 'example.js'), code.replace(/^\n/, ''));
writeFileSync(join(out, 'index.html'), page);
console.log(`@trace/chart → ${out} (trace-chart.js, trace-chart.iife.js, index.html, example.js)`);
