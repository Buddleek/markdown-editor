import { expect, test, type Page } from '@playwright/test';

/**
 * code-review-2026-10-13 修复的持久回归测试。
 * 每个 R 编号对应报告中的复现场景与验收条件。
 *
 * 断言注意：CodeMirror 6 是虚拟滚动，.cm-content 的 DOM 只包含视口附近
 * 的行——对文档末尾内容不得直接使用编辑器 textContent 断言；先 editorGoToEnd
 * 把光标滚到末尾再断言。内容验证一律用编辑器视口与 IndexedDB（落盘事实）。
 */

const WELCOME = '欢迎.md';
const WELCOME_PATH = `notes/${WELCOME}`;

async function openWelcome(page: Page) {
  await page.goto('/');
  await page.locator('.tree-label', { hasText: WELCOME }).first().click();
  await expect(page.locator('.cm-content')).toBeVisible();
}

async function editorTypeAtEnd(page: Page, text: string) {
  const editor = page.locator('.cm-content');
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
}

/** 光标移到文档末尾（虚拟滚动下让末尾行进入 DOM 以便断言）。 */
async function editorGoToEnd(page: Page) {
  const editor = page.locator('.cm-content');
  await editor.click();
  await page.keyboard.press('Control+End');
}

async function waitForSaved(page: Page) {
  await expect
    .poll(async () => (await page.locator('.status-save').textContent()) ?? '', { timeout: 20_000 })
    .toMatch(/已保存|无未保存更改/);
}

async function closeTab(page: Page, path: string) {
  await page.getByRole('button', { name: `关闭 ${path}` }).click();
}

/** 直接读取浏览器工作区 IndexedDB 中的文档正文（落盘事实）。 */
async function readDocFromDb(page: Page, path: string): Promise<string> {
  return page.evaluate(async (p) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('md-editor-workspace');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return await new Promise<string>((resolve) => {
      const get = db.transaction('files', 'readonly').objectStore('files').get(p);
      get.onsuccess = () => resolve(get.result ? new TextDecoder().decode(get.result.bytes) : '(无记录)');
    });
  }, path);
}

test('R01 关闭重开后再编辑可正常保存（编辑器/状态/落盘一致）', async ({ page }) => {
  await openWelcome(page);

  // 第一轮：编辑并确认保存
  await editorTypeAtEnd(page, '\nR01_MARKER_BEFORE_CLOSE');
  await waitForSaved(page);
  await expect(page.locator('.cm-content')).toContainText('R01_MARKER_BEFORE_CLOSE', { timeout: 10_000 });
  expect(await readDocFromDb(page, WELCOME_PATH)).toContain('R01_MARKER_BEFORE_CLOSE');

  // 关闭再重开
  await closeTab(page, WELCOME_PATH);
  await expect(page.getByRole('button', { name: `关闭 ${WELCOME_PATH}` })).toBeHidden();
  await page.locator('.tree-label', { hasText: WELCOME }).first().click();
  await expect(page.locator('.cm-content')).toBeVisible();
  await editorGoToEnd(page);
  await expect(page.locator('.cm-content')).toContainText('R01_MARKER_BEFORE_CLOSE', { timeout: 10_000 });

  // 第二轮：重开后的编辑必须驱动当前会话（此前会复用绑定旧会话的状态而假报已保存）
  await editorTypeAtEnd(page, '\nR01_MARKER_AFTER_REOPEN');
  await expect(page.locator('.cm-content')).toContainText('R01_MARKER_AFTER_REOPEN', { timeout: 10_000 });
  await waitForSaved(page);

  // 刷新重开：落盘内容包含两个标记
  await page.reload();
  await openWelcome(page);
  await editorGoToEnd(page);
  await expect(page.locator('.cm-content')).toContainText('R01_MARKER_BEFORE_CLOSE', { timeout: 10_000 });
  await expect(page.locator('.cm-content')).toContainText('R01_MARKER_AFTER_REOPEN', { timeout: 10_000 });
});

test('R02 自动保存触发前关闭标签不丢稿', async ({ page }) => {
  await openWelcome(page);
  await editorTypeAtEnd(page, '\nR02_IMMEDIATE_CLOSE_MARKER');
  // 不等待自动保存（1s 去抖）与状态提示，立即关闭
  await closeTab(page, WELCOME_PATH);
  await expect(page.getByRole('button', { name: `关闭 ${WELCOME_PATH}` })).toBeHidden();

  // 重新加载（模拟应用重开）：最新输入必须已落盘
  await page.reload();
  await openWelcome(page);
  expect(await readDocFromDb(page, WELCOME_PATH)).toContain('R02_IMMEDIATE_CLOSE_MARKER');
  await editorGoToEnd(page);
  await expect(page.locator('.cm-content')).toContainText('R02_IMMEDIATE_CLOSE_MARKER', { timeout: 10_000 });
});

test('R02 变体：普通标签切换保留编辑现场', async ({ page }) => {
  await openWelcome(page);
  await editorTypeAtEnd(page, '\nR02_SWITCH_TABS_MARKER');
  await page.locator('.tree-label', { hasText: 'GFM' }).first().click();
  await page.locator('.tree-label', { hasText: WELCOME }).first().click();
  await editorGoToEnd(page);
  await expect(page.locator('.cm-content')).toContainText('R02_SWITCH_TABS_MARKER', { timeout: 10_000 });
});

test('R09 删除未保存文档：原路径不再出现，回收站包含最新内容', async ({ page }) => {
  await openWelcome(page);
  await editorTypeAtEnd(page, '\nR09_DELETE_LATEST');

  // 不等自动保存，悬停文件树并删除
  const treeItem = page.locator('.tree-item', { hasText: WELCOME }).first();
  await treeItem.hover();
  await page.getByRole('button', { name: `删除 ${WELCOME_PATH}` }).click();
  await page.getByRole('button', { name: '移入回收站' }).click();

  // 标签关闭、树中不再出现
  await expect(page.getByRole('button', { name: `关闭 ${WELCOME_PATH}` })).toBeHidden();
  await expect(page.locator('.tree-label', { hasText: WELCOME })).toHaveCount(0);

  // 原路径在 IndexedDB 中不存在；回收站包含最新内容
  expect(await readDocFromDb(page, WELCOME_PATH)).toBe('(无记录)');
  const trash = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('md-editor-workspace');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return await new Promise<string>((resolve) => {
      const get = db.transaction('meta', 'readonly').objectStore('meta').get('trash');
      get.onsuccess = () => {
        const entries = (get.result ?? []) as Array<{ path: string; bytes: Uint8Array }>;
        resolve(entries.map((e) => `${e.path}:${new TextDecoder().decode(e.bytes)}`).join('|'));
      };
    });
  });
  expect(trash).toContain(`${WELCOME_PATH}`);
  expect(trash).toContain('R09_DELETE_LATEST');

  // 等待自动保存周期并重载：原文件不复活
  await page.waitForTimeout(1500);
  await page.reload();
  await page.waitForTimeout(2000);
  expect(await readDocFromDb(page, WELCOME_PATH)).toBe('(无记录)');
  await expect(page.locator('.tree-label', { hasText: WELCOME })).toHaveCount(0);
});

test('R04 用户允许前远程图片请求数为零', async ({ page }) => {
  let requestsBeforeConsent = 0;
  await page.route(/https?:\/\/review\.invalid\//, (route) => {
    requestsBeforeConsent += 1;
    return route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>',
    });
  });

  await openWelcome(page);
  await editorTypeAtEnd(page, '\n![](https://review.invalid/blocked.svg)\n');
  // 光标上移两行离开图片所在行：该块回到渲染形态（网络图片默认拦截），
  // 且保持在视口内可断言
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(page.locator('.cm-md-image-tip', { hasText: '网络图片已拦截' })).toBeVisible({
    timeout: 10_000,
  });
  // 给出异步窗口后仍不得有请求
  await page.waitForTimeout(500);
  expect(requestsBeforeConsent).toBe(0);

  // 点击允许后才发起请求（widget 内按钮已隔离 mousedown，不会触发"回退源码"）
  await page.locator('.cm-md-image button', { hasText: '本次加载' }).click();
  await expect
    .poll(() => requestsBeforeConsent, { timeout: 10_000 })
    .toBe(1);
  await expect(page.locator('.cm-md-image img[src*="review.invalid"]')).toBeVisible();
});

test('R05 Mermaid 图表随主题切换重新渲染', async ({ page }) => {
  await page.goto('/');
  // 新建含 mermaid 的文档（限定侧栏作用域：空状态也有同名「新建文档」按钮）
  await page.locator('.side-actions').getByRole('button', { name: '新建文档' }).click();
  const pathInput = page.locator('#path-input');
  await pathInput.fill('R05图表.md');
  await page.getByRole('button', { name: '创建' }).click();
  await expect(page.locator('.cm-content')).toBeVisible();

  await editorTypeAtEnd(page, ['```mermaid', 'graph TD', '  A[Alpha] --> B[Beta]', '```', ''].join('\n'));
  // 收尾换行后光标已离开代码块：整块渲染为图表（懒加载 mermaid 运行时）
  await expect(page.locator('.cm-content .mermaid-diagram svg')).toBeVisible({ timeout: 30_000 });

  const svgLight = await page.locator('.cm-content .mermaid-diagram svg').innerHTML();

  // 切换深色主题：图表应基于保留的图源重渲染（配色变化）
  await page.getByRole('button', { name: '切换到深色主题' }).click();
  await expect
    .poll(async () => page.locator('.cm-content .mermaid-diagram svg').innerHTML(), { timeout: 30_000 })
    .not.toBe(svgLight);

  // 切回浅色：应再次变化，且不残留重复节点
  const svgDark = await page.locator('.cm-content .mermaid-diagram svg').innerHTML();
  await page.getByRole('button', { name: '切换到浅色主题' }).click();
  await expect
    .poll(async () => page.locator('.cm-content .mermaid-diagram svg').innerHTML(), { timeout: 30_000 })
    .not.toBe(svgDark);
  expect(await page.locator('.cm-content .mermaid-diagram').count()).toBe(1);
});
