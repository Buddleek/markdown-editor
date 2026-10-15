import { expect, test } from '@playwright/test';

/**
 * 计划书附录 B 的最短链路：输入一段中文 → 保存 → 关闭 → 重开 → 内容仍在。
 * 使用 msedge 频道运行（见 playwright.config.ts）。
 */
test('中文输入 → 自动保存 → 重开不丢', async ({ page }) => {
  await page.goto('/');

  // 种子文档出现在文件树中
  const treeDoc = page.locator('.tree-label', { hasText: '欢迎.md' }).first();
  await expect(treeDoc).toBeVisible();

  // 打开欢迎文档并输入中文
  await treeDoc.click();
  const editor = page.locator('.cm-content');
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('冒烟测试：你好，编辑器。');

  // 输入即渲染：光标所在行为源码形态，文本立即可见
  await expect(editor).toContainText('冒烟测试', { timeout: 5000 });

  // 等待自动保存完成（状态栏回到已保存）
  await expect
    .poll(async () => (await page.locator('.status-save').textContent()) ?? '', { timeout: 10_000 })
    .toMatch(/已保存|无未保存更改/);

  // 关闭后重新打开（关闭按钮的 aria-label 含完整路径）。
  // CodeMirror 虚拟滚动：重开后光标在文档头部，先滚到末尾再断言内容。
  await page.getByRole('button', { name: '关闭 notes/欢迎.md' }).click();
  await treeDoc.click();
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.press('Control+End');
  await expect(editor).toContainText('冒烟测试：你好，编辑器。', { timeout: 10_000 });
});
