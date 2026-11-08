import { defineConfig } from 'vite';

// Dev server proxies the agent runtime API; production build is served by the runtime itself.
export default defineConfig({
  server: { port: 5173, proxy: { '/api': 'http://localhost:8787' } },
  build: { outDir: 'dist', chunkSizeWarningLimit: 1600, sourcemap: false },
});
