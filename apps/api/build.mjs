// Bundles the API (and the @trace/* workspace packages it imports) into dist/.
// npm dependencies stay external and are installed in the runtime image.
import { build } from 'esbuild';

const externalizeNpm = {
  name: 'externalize-npm',
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, (args) => {
      if (args.path.startsWith('@trace/') || args.path.startsWith('node:')) return undefined;
      return { path: args.path, external: true };
    });
  },
};

for (const entry of ['server', 'migrate', 'backup']) {
  await build({
    entryPoints: [`src/${entry}.ts`],
    outfile: `dist/${entry}.mjs`,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: true,
    plugins: [externalizeNpm],
    logLevel: 'info',
  });
}
