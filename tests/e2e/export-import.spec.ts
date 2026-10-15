import { expect, test } from '@playwright/test';

/**
 * 迁移闭环（EXPORT-01 逆向 / M3 跨端数据迁移）：
 * 导出整个工作区 ZIP → 再导入 → 内容恢复（冲突改名，不覆盖现有文档）。
 */
test('导出工作区 ZIP → 导入恢复 roundtrip', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.tree-label', { hasText: '欢迎.md' }).first()).toBeVisible();

  // 导出整个工作区
  await page.getByRole('button', { name: '导出 ▾' }).click();
  const downloadPromise = page.waitForEvent('download', { timeout: 20_000 });
  // 菜单容器是 role=menu，内部为普通 button（无 menuitem 角色）
  await page.locator('[role="menu"] button', { hasText: '整个工作区' }).click();
  const download = await downloadPromise;

  // 导入同一份 ZIP：现有文件冲突改名，不覆盖。
  // 注意：download.path() 是无扩展名的临时文件名，会被导入分流当成普通文件；
  // 先 saveAs 保留 .zip 后缀再上传。setInputFiles 自动派发的 change 能触发
  // React onChange（此前失败根因是 Vite 预构建 reload，已改为静态导入）。
  const saveTo = `test-results/__export-${Date.now()}.zip`;
  await download.saveAs(saveTo);
  await page.setInputFiles('.side-actions input[type="file"]', saveTo);
  await expect(page.locator('.toast', { hasText: '已从包导入' })).toBeVisible({ timeout: 15_000 });

  // 树中出现冲突改名副本（notes/欢迎.md → notes/欢迎 (1).md）
  await expect(page.locator('.tree-label', { hasText: '欢迎 (1).md' })).toBeVisible();
  // 原文档仍在且内容未被覆盖（首行标题，光标默认在文档头部，直接可见）
  await page.locator('.tree-label', { hasText: '欢迎.md' }).first().click();
  await expect(page.locator('.cm-content')).toContainText('欢迎使用 Markdown 编辑器', { timeout: 10_000 });
  // 附件目录也被恢复
  await expect(page.locator('.tree-label', { hasText: 'GFM 语法示例 (1).md' })).toBeVisible();
});
