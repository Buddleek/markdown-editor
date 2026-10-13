import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const r = (p: string) => resolve(import.meta.dirname, p);

// 源码别名：测试直接消费各包 src，无需先构建 dist
export const aliases = {
  '@md/storage-contracts': r('packages/storage-contracts/src'),
  '@md/editor-core': r('packages/editor-core/src'),
  '@md/workspace-core': r('packages/workspace-core/src'),
  '@md/markdown-renderer': r('packages/markdown-renderer/src'),
  '@md/search-core': r('packages/search-core/src'),
  '@md/sync-core': r('packages/sync-core/src'),
  '@md/ai-adapter': r('packages/ai-adapter/src'),
  '@md/storage-browser': r('packages/storage-browser/src'),
  '@md/storage-native': r('packages/storage-native/src'),
  '@md/ui': r('packages/ui/src'),
};

export default defineConfig({
  resolve: { alias: aliases },
  test: {
    environment: 'node',
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'tests/**/*.test.ts'],
    exclude: ['tests/e2e/**'],
  },
});
