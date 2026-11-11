import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

/**
 * R12：生产构建下 CSP 行为验证。
 * dev server 不注入 CSP，因此这里单独启动 `vite preview` 服务生产产物：
 * 授权前远程图片请求数为零（应用层字符串中和），点击「本次加载」后请求成功、
 * 图片可见（CSP img-src 放行 http/https）。
 */
test.describe.configure({ mode: 'serial' });

let preview: ChildProcess;
let workDir: string;

async function waitForServer(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // 尚未就绪
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`preview server 未在 ${timeoutMs}ms 内就绪：${url}`);
}

test.beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'md-preview-'));
  preview = spawn('pnpm', ['--filter', '@md/web', 'exec', 'vite', 'preview', '--port', '4173', '--strictPort'], {
    shell: process.platform === 'win32',
    stdio: 'ignore',
    cwd: join(__dirname, '..', '..'),
  });
  await waitForServer('http://localhost:4173/');
});

test.afterAll(async () => {
  if (preview?.pid) {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(preview.pid), '/T', '/F'], { shell: true, stdio: 'ignore' });
    } else {
      preview.kill('SIGTERM');
    }
  }
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
});

test('首次加载后即使关闭 HTTP 缓存，仍可离线重开和加载图表模块', async ({ page, context }) => {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await page.goto('http://localhost:4173/');
  await expect(page.locator('.tree-label', { hasText: '欢迎.md' })).toBeVisible();
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((resolve) => navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), { once: true }));
    }
  });
  await context.setOffline(true);
  await page.reload();
  await page.locator('.tree-label', { hasText: '欢迎.md' }).click();
  const editor = page.locator('.cm-content');
  await editor.fill('# 离线图表\n\n```mermaid\ngraph LR\nA-->B\n```\n\n结束');
  await page.keyboard.press('Control+Home');
  await expect(page.locator('.mermaid-diagram svg')).toBeVisible();
  await context.setOffline(false);
});

test('生产产物：CSP 就位，网络图片授权前零请求、授权后可加载', async ({ page }) => {
  let allowedRequests = 0;
  await page.route(/https?:\/\/review\.invalid\//, (route) => {
    allowedRequests += 1;
    return route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="red"/></svg>',
    });
  });

  await page.goto('http://localhost:4173/');
  await page.waitForTimeout(2000);

  // 确认测的是生产产物（含注入的 CSP meta）
  await expect(page.locator('meta[http-equiv="Content-Security-Policy"]')).toHaveCount(1);

  await page.locator('.tree-label', { hasText: '欢迎.md' }).first().click();
  const editor = page.locator('.cm-content');
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('\n![](https://review.invalid/allowed.svg)\n');
  // 光标上移两行离开图片行：渲染为图片 widget（网络图片默认拦截占位）
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');

  // 默认拦截占位出现；给出异步窗口后仍零请求
  await expect(page.locator('.cm-md-image-tip', { hasText: '网络图片已拦截' })).toBeVisible({
    timeout: 10_000,
  });
  await page.waitForTimeout(600);
  expect(allowedRequests).toBe(0);

  // 用户允许后：请求发出且图片可见（不被 CSP 拦截）
  await page.locator('.cm-md-image button', { hasText: '本次加载' }).click();
  await expect
    .poll(() => allowedRequests, { timeout: 10_000 })
    .toBe(1);
  await expect(page.locator('.cm-md-image img[src*="review.invalid"]')).toBeVisible();
  await expect
    .poll(async () =>
      page.locator('.cm-md-image img[src*="review.invalid"]').evaluate((el: HTMLImageElement) => el.naturalWidth),
    )
    .toBe(16);
});
