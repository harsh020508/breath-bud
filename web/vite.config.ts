import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The PWA is served from the site root, so absolute asset paths are safe and the
// service worker scope stays at `/`.
export default defineConfig({
  plugins: [react()],
  // The bioacoustics worker dynamically imports the MediaPipe runtime, which
  // splits its bundle, so the worker must be emitted as an ES module.
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
    assetsInlineLimit: 0,
    sourcemap: false,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
  },
});
