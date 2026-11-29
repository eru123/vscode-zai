import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The chat webview: built from ui/ into dist/webview with stable file names,
// so the host can reference index.js and index.css without a manifest.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  base: './',
  resolve: {
    alias: {
      // protocol.ts (through session.ts) imports node:crypto for randomUUID.
      'node:crypto': fileURLToPath(new URL('./src/lib/crypto.ts', import.meta.url)),
    },
  },
  build: {
    outDir: '../dist/webview',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        entryFileNames: 'index.js',
        chunkFileNames: '[name].js',
        assetFileNames: '[name][extname]',
      },
    },
  },
});
