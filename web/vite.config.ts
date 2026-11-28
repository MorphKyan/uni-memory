import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ mode }) => {
  const journal = mode === 'journal';
  return {
    root: fileURLToPath(new URL(journal ? './journal/' : '.', import.meta.url)),
    base: journal ? '/journal/' : '/admin/',
    plugins: journal ? [vue()] : [vue(), tailwindcss()],
    build: { outDir: journal ? '../../dist/web/journal' : '../dist/web', emptyOutDir: true },
  };
});
