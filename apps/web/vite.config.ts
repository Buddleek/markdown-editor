import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const r = (p: string) => resolve(import.meta.dirname, p);

// 源码别名：开发/构建直接消费各包 src，无需先构建 dist
const aliases = Object.fromEntries(
  [
    'storage-contracts',
    'editor-core',
    'workspace-core',
    'markdown-renderer',
    'search-core',
    'storage-browser',
    'storage-native',
    'ui',
  ].map((name) => [`@md/${name}`, r(`../../packages/${name}/src`)]),
);

export default defineConfig({
  base: './',
  plugins: [react()],
  resolve: { alias: aliases },
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    target: 'es2022',
    sourcemap: true,
  },
});
