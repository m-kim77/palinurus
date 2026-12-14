import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// The translation content script is injected with chrome.scripting.executeScript({ files }),
// which runs classic scripts only: build it on its own as one self-contained file.
export default defineConfig(({ mode }) => ({
  build: {
    outDir: process.env.EXT_DIR || 'dist',
    emptyOutDir: false,
    sourcemap: mode === 'development' ? 'inline' : false,
    minify: mode !== 'development',
    lib: {
      entry: resolve(import.meta.dirname, 'src/translate/content.ts'),
      formats: ['iife'],
      name: 'PalinurusTranslate',
      fileName: () => 'translate.js',
    },
  },
}));
