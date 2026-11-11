import { expect, test } from '@playwright/test';

/**
 * AI 改写端到端（v1.x，计划书第 7 章安全边界）：
 * 选区 → 明示发送范围 → 显式授权发送 → diff 呈现 → 接受（单事务）→ 保存链路不受影响。
 * chat/completions 经路由拦截 mock，同时捕获请求体验证「最小上下文」。
 */
test('AI 改写：最小上下文发送、diff 接受写入并正常保存', async ({ page }) => {
  const requests: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
  await page.route('**/v1/chat/completions', async (route) => {
    requests.push(route.request().postDataJSON() as { model: string; messages: Array<{ role: string; content: string }> });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ choices: [{ message: { content: '改写后的句子内容。' } }] }),
    });
  });

  // 预置 AI 配置（服务/模型进设置 JSON，密钥进凭据 localStorage 键）
  await page.addInitScript(() => {
    localStorage.setItem('md-editor.ai', JSON.stringify({ endpoint: 'http://ai.test', model: 'e2e-model' }));
    localStorage.setItem('md-editor.secret.aiApiKey', 'sk-e2e-test');
  });

  await page.goto('/');
  await page.locator('.tree-label', { hasText: '欢迎.md' }).first().click();
  const editor = page.locator('.cm-content');
  await expect(editor).toBeVisible();

  // 第一行（标题文本）内选中 4 个字符
  await page.locator('.cm-line').first().click();
  await page.keyboard.press('Home');
  for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowRight');

  // 打开 AI 对话框：发送范围明示（显式授权的前置）
  await page.getByRole('button', { name: 'AI 助手（改写/摘要/翻译/结构建议）' }).click();
  const modal = page.locator('.modal', { hasText: 'AI 助手' });
  await expect(modal).toBeVisible();
  await expect(modal).toContainText('发送范围：选区 4 字');
  await expect(modal).toContainText('http://ai.test');

  // 显式授权发送 → diff 呈现
  await modal.getByRole('button', { name: '发送给 AI' }).click();
  await expect(modal.locator('.diff-view')).toBeVisible({ timeout: 15_000 });

  // 最小上下文：请求只含选区与指令，不含文档其余部分
  expect(requests).toHaveLength(1);
  expect(requests[0]!.model).toBe('e2e-model');
  const allContent = JSON.stringify(requests[0]!.messages);
  expect(allContent).not.toContain('快捷键');
  expect(allContent).not.toContain('数据安全须知');
  expect(allContent).toContain('【正文】');

  // 接受 → 单事务写入编辑器（一次撤销）
  await modal.getByRole('button', { name: '接受改写' }).click();
  await expect(editor).toContainText('改写后的句子内容');

  // 保存链路不受影响：自动保存回到已保存
  await expect
    .poll(async () => (await page.locator('.status-save').textContent()) ?? '', { timeout: 10_000 })
    .toMatch(/已保存|无未保存更改/);

  // 撤销一步即整体回退（单事务）
  await editor.click();
  await page.keyboard.press('ControlOrMeta+Z');
  await expect(editor).not.toContainText('改写后的句子内容');
  await expect(page.locator('.cm-content')).toContainText('欢迎使用');
});
