import { defineConfig, devices } from '@playwright/test';

/**
 * E2E 冒烟（QA-01 的 Web 部分）：桌面/Web MVP 的最短链路。
 * 原生端的权限、输入法与升级测试不能被 Web 测试替代（计划书 3.1 测试策略）。
 * 首次运行前：`pnpm exec playwright install chromium`
 */
export default defineConfig({
  testDir: '.',
  timeout: 60_000,
  retries: process.env.CI ? 1 : 0,
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'on-first-retry',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm --filter @md/web dev',
    port: 5173,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
