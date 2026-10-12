import { expect, test } from '@playwright/test';

/**
 * 计划书附录 B 的最短链路：输入一段中文 → 保存 → 关闭 → 重开 → 导出可用。
 * 本文件为脚手架；先 `pnpm exec playwright install chromium` 再 `pnpm e2e`。
 */
test('中文输入 → 自动保存 → 重开不丢', async ({ page }) => {
  await page.goto('/');

  // 种子文档出现在文件树中
  await expect(page.getByRole('button', { name: '欢迎.md' }).first()).toBeVisible();

  // 打开欢迎文档并输入中文
  await page.getByRole('button', { name: '欢迎.md' }).first().click();
  const editor = page.locator('.cm-content');
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.type('冒烟测试：你好，编辑器。');

  // 预览同步出现（双栏模式）
  const preview = page.locator('.preview-body');
  await expect(preview).toContainText('冒烟测试', { timeout: 5000 });

  // 等待自动保存完成（状态栏回到已保存）
  await expect(page.locator('.status-save')).toContainText(/已保存|无未保存更改/, { timeout: 10_000 });

  // 重开（关闭后重新打开）
  await page.getByRole('button', { name: '关闭 欢迎.md' }).click();
  await page.getByRole('button', { name: '欢迎.md' }).first().click();
  await expect(editor).toContainText('冒烟测试：你好，编辑器。');
});
