import { defineConfig } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.resolve(__dirname, 'web'),
  base: '/',
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 1800,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/@codemirror') || id.includes('node_modules/@lezer')) {
            return 'codemirror-vendor';
          }
          if (id.includes('node_modules/highlight.js')) {
            return 'hljs-vendor';
          }
          if (id.includes('node_modules/katex')) {
            return 'katex-vendor';
          }
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4193',
        changeOrigin: false,
      },
      '/ws': {
        target: 'ws://127.0.0.1:4193',
        ws: true,
        changeOrigin: false,
      },
    },
  },
});
