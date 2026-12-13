import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The browser always talks to its own origin. In development Vite proxies /api (and the
// /api/v1/stream WebSocket upgrade) to the API on :3000; in production one server serves both.
// Two pages: the Trace app (index.html) and the chart lab (lab.html). @trace/chart is our own chart library,
// resolved from source (packages/chart) so there is no separate build step for it.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@trace/chart': fileURLToPath(new URL('../../packages/chart/src/index.ts', import.meta.url)) },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:3000', ws: true, changeOrigin: false },
      '/healthz': 'http://127.0.0.1:3000',
      '/readyz': 'http://127.0.0.1:3000',
      '/llms.txt': 'http://127.0.0.1:3000',
      '/.well-known': 'http://127.0.0.1:3000',
      '/mcp': 'http://127.0.0.1:3000',
    },
  },
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        lab: fileURLToPath(new URL('./lab.html', import.meta.url)),
      },
    },
  },
});
