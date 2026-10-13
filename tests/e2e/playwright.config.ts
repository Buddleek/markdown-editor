import { defineConfig, devices } from '@playwright/test';

/**
 * E2E 冒烟与回归（QA-01 的 Web 部分 + code-review-2026-10-13 的 R01/R02/R04/R05）。
 * 原生端的权限、输入法与升级测试不能被 Web 测试替代（计划书 3.1 测试策略）。
 *
 * 浏览器：本地用系统 Microsoft Edge（channel: 'msedge'）；CI（ubuntu）用 chromium，
 * 需 `pnpm exec playwright install --with-deps chromium`。
 */
export default defineConfig({
  testDir: '.',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  retries: process.env.CI ? 1 : 0,
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: process.env.CI ? 'chromium' : 'msedge',
      use: {
        ...devices['Desktop Chrome'],
        ...(process.env.CI ? {} : { channel: 'msedge' }),
      },
    },
  ],
  webServer: {
    command: 'pnpm --filter @md/web dev',
    port: 5173,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
