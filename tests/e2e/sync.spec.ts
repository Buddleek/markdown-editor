import { existsSync } from 'node:fs';
import { execSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

/**
 * 多设备同步端到端（M4）：真实 sync-server + 两个隔离的浏览器上下文
 * （各自的 IndexedDB/localStorage = 两台独立设备）。
 * 链路：设备 A 建稿并推送 → 设备 B 拉取并修改推送 → 设备 A 再改再同步
 * → 推送冲突 → 冲突差异视图 → 采用云端版本 → 双端内容收敛。
 */

const SYNC_PORT = 8791;
const SYNC_BASE = `http://127.0.0.1:${SYNC_PORT}`;
const DOC = 'notes/共享.md';

let server: ReturnType<typeof spawn> | undefined;
let dataDir: string;

async function waitServerReady(): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${SYNC_BASE}/v1/health`);
      if (res.ok) return;
    } catch {
      // 未就绪，继续等待
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('sync-server 启动超时');
}

test.beforeAll(async () => {
  // CI 上 dist 可能缺失：先构建 sync-server（tsc 约 2s）
  const distEntry = join(process.cwd(), 'apps/sync-server/dist/index.js');
  if (!existsSync(distEntry)) {
    execSync('pnpm --filter @md/sync-server build', { cwd: process.cwd(), stdio: 'ignore' });
  }
  dataDir = await mkdtemp(join(tmpdir(), 'md-editor-sync-e2e-'));
  server = spawn(process.execPath, [distEntry], {
    cwd: join(process.cwd(), 'apps/sync-server'),
    env: { ...process.env, PORT: String(SYNC_PORT), HOST: '127.0.0.1', SYNC_DATA_DIR: dataDir },
    stdio: 'ignore',
  });
  await waitServerReady();
  // 连通性自检：注册端点可从 Node 侧访问（排除服务器自身问题）
  const probe = await fetch(`${SYNC_BASE}/v1/devices/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'probe' }),
  });
  if (!probe.ok) throw new Error(`注册端点自检失败：${probe.status}`);
});

test.afterAll(async () => {
  server?.kill();
  await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
});

/** 在设置对话框连接同步服务并注册设备。 */
async function connectSync(page: Page, deviceName: string): Promise<void> {
  await page.getByRole('button', { name: '设置' }).click();
  await page.locator('#sync-url').fill(SYNC_BASE);
  await page.locator('#sync-device').fill(deviceName);
  await page.getByRole('button', { name: '连接并注册设备' }).click();
  // 成功/失败都有 toast：把失败文案带出来便于定位
  const toast = page.locator('.toast').first();
  await expect(toast).toBeVisible({ timeout: 20_000 });
  const text = (await toast.textContent()) ?? '';
  expect(text, `连接 toast：${text}`).toContain('已连接同步服务');
}

/** 点击「立即同步」并等待完成提示（返回 toast 文本供断言）。
 *  - 先等上一轮 toast 过期（最长 12s），避免匹配到旧报告；
 *  - 自确保设置对话框打开（上一次的「完成」会关闭它）；
 *  - 点击后按钮立即变为「同步中…」，按名称匹配会让点击重试卡死——
 *    用同时匹配两种文案的定位器。 */
async function syncNow(page: Page): Promise<string> {
  await expect(page.locator('.toast')).toHaveCount(0, { timeout: 15_000 });
  if ((await page.locator('.modal').count()) === 0) {
    await page.getByRole('button', { name: '设置' }).click();
  }
  await expect(page.locator('.modal')).toBeVisible();
  const btn = page.locator('.modal .modal-actions button', { hasText: /立即同步|同步中/ });
  try {
    await btn.click({ timeout: 15_000 });
  } catch (err) {
    const state = await page.evaluate(() => ({
      dialogs: document.querySelectorAll('.modal').length,
      tabs: document.querySelectorAll('.tab').length,
      statusbar: document.querySelector('.statusbar')?.textContent?.slice(0, 60) ?? null,
      toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent),
      url: location.href,
    }));
    throw new Error(`同步按钮点击失败，页面状态 ${JSON.stringify(state)}`, { cause: err });
  }
  const toast = page.locator('.toast-area .toast:last-child', { hasText: '同步完成' });
  await expect(toast).toBeVisible({ timeout: 30_000 });
  const text = (await toast.textContent()) ?? '';
  await page.getByRole('button', { name: '完成', exact: true }).click();
  return text;
}

async function openDoc(page: Page, path: string): Promise<void> {
  await page.locator('.tree-label', { hasText: path.split('/').pop()! }).first().click();
  await expect(page.locator('.cm-content')).toBeVisible();
}

async function typeIntoEditor(page: Page, text: string): Promise<void> {
  const editor = page.locator('.cm-content');
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
  // 等待自动保存落盘（1s 去抖 + 写入）
  await expect
    .poll(async () => (await page.locator('.status-save').textContent()) ?? '', { timeout: 10_000 })
    .toMatch(/已保存|无未保存更改/);
}

test('多设备同步：推送 → 拉取 → 双端修改冲突 → 差异视图采用云端 → 收敛', async ({ browser }) => {
  test.setTimeout(300_000);
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  for (const p of [pageA, pageB]) {
    p.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)));
  }

  // ---------- 设备 A：建稿、连接、首次推送 ----------
  await pageA.goto('/');
  await pageA.locator('.tree-label', { hasText: '欢迎.md' }).first().waitFor();
  await pageA.getByRole('button', { name: '新建文档' }).first().click();
  await pageA.locator('#path-input').fill(DOC);
  await pageA.getByRole('button', { name: '创建' }).click();
  await typeIntoEditor(pageA, '\n\nA 的第一版');
  await connectSync(pageA, 'e2e-device-a');
  const syncA1 = await syncNow(pageA);
  expect(syncA1).toContain('推送 3');

  // ---------- 设备 B：连接、拉取、修改并推送 v2 ----------
  await pageB.goto('/');
  await pageB.locator('.tree-label', { hasText: '欢迎.md' }).first().waitFor();
  await connectSync(pageB, 'e2e-device-b');
  const syncB1 = await syncNow(pageB);
  expect(syncB1).toContain('拉取 1'); // A 的共享稿（种子文档双端同内容，冲突副本不计拉取）
  await openDoc(pageB, DOC);
  await expect(pageB.locator('.cm-content')).toContainText('A 的第一版', { timeout: 10_000 });
  await typeIntoEditor(pageB, '\nB 的修改');
  const syncB2 = await syncNow(pageB);
  // 除本稿外，首轮种子文档的冲突副本此时也会作为新文件推送
  expect(syncB2).toMatch(/推送 [1-9]/);

  // ---------- 设备 A：改同一文档再同步 → 推送冲突 → 差异视图 ----------
  await openDoc(pageA, DOC);
  await typeIntoEditor(pageA, '\nA 的并发修改');
  // 同步入口在设置对话框内（syncNow 的「完成」会关闭它，这里重新打开）
  await pageA.getByRole('button', { name: '设置' }).click({ timeout: 15_000 });
  await expect(pageA.locator('.modal')).toBeVisible();
  // 点击后按钮立即变为「同步中…」，用同时匹配两种文案的定位器
  await pageA.locator('.modal .modal-actions button', { hasText: /立即同步|同步中/ }).click({ timeout: 15_000 });
  const conflictToast = pageA.locator('.toast-area .toast:last-child', { hasText: '冲突副本' });
  await expect(conflictToast).toBeVisible({ timeout: 30_000 });
  expect((await conflictToast.textContent()) ?? '').toContain('推送 0');

  // 冲突差异视图：本地 = A 的并发修改（基线 + 修改），云端 = B 的修改
  await conflictToast.locator('.toast-action', { hasText: '查看差异' }).click({ timeout: 10_000 });
  const dialog = pageA.locator('.modal', { hasText: '同步冲突' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.diff-row.diff-add').filter({ hasText: 'B 的修改' })).toHaveCount(1);
  await expect(dialog.locator('.diff-row.diff-del').filter({ hasText: 'A 的并发修改' })).toHaveCount(1);

  // 采用云端版本：主路径写入云端文本、副本清理、会话重载
  await dialog.getByRole('button', { name: '采用云端版本' }).click({ timeout: 15_000 });
  await expect(dialog.locator('.modal-body')).toContainText('全部处理完成');
  await dialog.getByRole('button', { name: '完成' }).click({ timeout: 10_000 });
  // 会话已按云端版本重载；短文档整体在视口内，直接断言编辑器内容
  await expect(pageA.locator('.cm-content')).toContainText('B 的修改', { timeout: 10_000 });
  await expect(pageA.locator('.cm-content')).not.toContainText('A 的并发修改');

  // ---------- 收敛：A 再同步零冲突；B 拉取后内容一致 ----------
  // 冲突同步的设置对话框仍开着；syncNow 自确保对话框打开，不要再点被
  // modal-mask 拦截的「设置」按钮（那会让点击等待超时）
  const syncA2 = await syncNow(pageA);
  expect(syncA2).not.toContain('冲突');

  const syncB3 = await syncNow(pageB);
  expect(syncB3).toContain('推送 0');
  await pageB.locator('.tree-label', { hasText: '共享.md' }).first().click();
  await expect(pageB.locator('.cm-content')).toContainText('B 的修改');

  await ctxA.close();
  await ctxB.close();
});
