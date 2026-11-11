import { expect, test, type Page } from '@playwright/test';

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0K0AAAAASUVORK5CYII=', 'base64');

async function openFixture(page: Page, content: string) {
  await page.goto('/');
  await expect(page.locator('.tree-label', { hasText: '欢迎.md' })).toBeVisible();
  await page.evaluate(async ({ content, pixel }) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('md-editor-workspace');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite');
      const files = [
        { path: 'render-review.md', bytes: new TextEncoder().encode(content) },
        { path: 'next.md', bytes: new TextEncoder().encode('# TABLE_LINK_DESTINATION\n') },
        { path: 'assets/p.png', bytes: new Uint8Array(pixel) },
      ];
      for (const file of files) tx.objectStore('files').put({ ...file, size: file.bytes.length, mtimeMs: Date.now() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, { content, pixel: [...pixel] });
  await page.reload();
  await page.locator('.tree-label', { hasText: 'render-review.md' }).click();
  await expect(page.locator('.cm-content')).toBeVisible();
}

test('表格附件、网络图片授权按钮与内部链接均可使用，图片保留 alt', async ({ page }) => {
  let remoteRequests = 0;
  await page.route('https://images.example.test/p.png', async (route) => {
    remoteRequests++;
    await route.fulfill({ contentType: 'image/png', body: pixel });
  });
  await openFixture(page, '# 图片表格\n\n![outside](assets/p.png)\n\n| local | remote | link |\n| --- | --- | --- |\n| ![inside](assets/p.png) | ![remote](https://images.example.test/p.png) | [open next](next.md) |\n');
  const table = page.locator('.cm-md-table');
  await expect(table.locator('table')).toBeVisible();
  for (const alt of ['outside', 'inside']) {
    const img = page.locator(`.cm-content img[alt="${alt}"]`);
    await expect(img).toHaveAttribute('src', /^blob:/);
    await expect.poll(() => img.evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBe(1);
  }
  expect(remoteRequests).toBe(0);
  await table.getByRole('button', { name: '本次加载' }).click();
  await expect.poll(() => remoteRequests).toBe(1);
  await expect.poll(() => table.locator('img[alt="remote"]').evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBe(1);
  await table.getByRole('link', { name: 'open next' }).click();
  await expect(page.locator('.cm-content')).toContainText('TABLE_LINK_DESTINATION');
});

test('自动链接与裸 URL 保持可见并使用外部导航', async ({ page }) => {
  await openFixture(page, '# Links\n\n<https://angle.example.test>\n\nhttps://bare.example.test\n\nwww.example.test\n\n<reader@example.test>\n');
  await page.evaluate(() => {
    (window as unknown as { openedLinks: string[] }).openedLinks = [];
    window.open = (url) => {
      (window as unknown as { openedLinks: string[] }).openedLinks.push(String(url));
      return null;
    };
  });
  for (const label of ['https://angle.example.test', 'https://bare.example.test', 'www.example.test', 'reader@example.test']) {
    const link = page.locator('.cm-md-link-text').filter({ hasText: label });
    await expect(link).toBeVisible();
    await link.click();
  }
  expect(await page.evaluate(() => (window as unknown as { openedLinks: string[] }).openedLinks)).toEqual([
    'https://angle.example.test', 'https://bare.example.test', 'https://www.example.test', 'mailto:reader@example.test',
  ]);
});

test('Shift 点击表格延伸选区而不吞掉鼠标事件', async ({ page }) => {
  await openFixture(page, '# Select\n\n| one | two |\n| --- | --- |\n| cell | cell |\n\nend\n');
  const table = page.locator('.cm-md-table');
  await expect(table.locator('table')).toBeVisible();
  await page.locator('.cm-line').first().click();
  await page.keyboard.press('Home');
  await table.locator('th').first().click({ modifiers: ['Shift'] });
  await expect.poll(() => page.evaluate(() => window.getSelection()?.isCollapsed)).toBe(false);
  await expect(page.locator('.cm-content')).toContainText('| one | two |');
});
