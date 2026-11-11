import { createHash } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

const dirtyPath = 'notes/欢迎.md';
const switchedPath = 'notes/GFM 语法示例.md';

async function readDiskText(page: Page, path: string): Promise<string> {
  return page.evaluate((name) => new Promise<string>((resolve, reject) => {
    const open = indexedDB.open('md-editor-workspace');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const get = db.transaction('files').objectStore('files').get(name);
      get.onerror = () => { db.close(); reject(get.error); };
      get.onsuccess = () => {
        db.close();
        if (!get.result) reject(new Error(`找不到已落盘的文档：${name}`));
        else resolve(new TextDecoder('utf-8', { ignoreBOM: true }).decode(get.result.bytes));
      };
    };
  }), path);
}

async function configureAutoSync(page: Page) {
  const time = new Date('2026-10-20T00:00:00Z');
  await page.clock.install({ time });
  await page.clock.pauseAt(new Date(time.getTime() + 1_000));
  await page.goto('/');
  await expect(page.locator('.tree-label', { hasText: '欢迎.md' })).toBeVisible();
  await page.evaluate(async () => {
    const workspaceId = await new Promise<string>((resolve, reject) => {
      const open = indexedDB.open('md-editor-workspace');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const get = db.transaction('meta').objectStore('meta').get('sync-workspace-id');
        get.onerror = () => { db.close(); reject(get.error); };
        get.onsuccess = () => { db.close(); resolve(get.result); };
      };
    });
    localStorage.setItem('md-editor.sync', JSON.stringify({
      workspaceId,
      serverUrl: `${location.origin}/mock-sync`, deviceId: 'local-device', deviceName: '本地',
      autoSync: true, autoSyncIntervalMin: 1, token: 'test-token',
    }));
  });
  await page.route('**/mock-sync/v1/sync/operations', async (route) => {
    const op = route.request().postDataJSON();
    await route.fulfill({ json: { status: 'applied', operationId: op.operationId, revision: 1 } });
  });
}

test('后台拉取保留未保存稿，切换中的标签从新会话继续保存', async ({ page }) => {
  await configureAutoSync(page);

  const draft = '请求期间输入的本地草稿';
  const remoteDirty = '# 云端保留的正文\n';
  const remoteSwitched = '\uFEFF# 切换后收到的云端正文\r\n\r\n保留换行格式\r\n';
  const editedAfterPull = '更新后保存的新编辑';
  const requestedPull = Promise.withResolvers<void>();
  const releasePull = Promise.withResolvers<void>();
  await page.route('**/mock-sync/v1/sync/changes?**', async (route) => {
    requestedPull.resolve();
    await releasePull.promise;
    await route.fulfill({ json: {
      cursor: '2',
      hasMore: false,
      changes: [[dirtyPath, remoteDirty], [switchedPath, remoteSwitched]].map(([path, content], index) => ({
        documentId: path, path, content, deviceId: 'remote-device', operationId: `remote-${index}`,
        revision: 2, type: 'upsert', deleted: false,
      })),
    } });
  });

  const editor = page.locator('.cm-content');
  const switchTo = (path: string) => page.getByRole('tab').getByTitle(path, { exact: true }).click();
  try {
    await page.goto('/');
    await page.locator('.tree-label', { hasText: 'GFM 语法示例.md' }).click();
    await expect(editor).toBeVisible();
    await page.locator('.tree-label', { hasText: '欢迎.md' }).click();
    await expect(editor).toContainText('欢迎使用');

    await page.clock.fastForward(60_000);
    await requestedPull.promise;
    await editor.focus();
    await page.keyboard.insertText(`\n${draft}\n`);
    await expect(editor).toContainText(draft);
    await switchTo(switchedPath);
    releasePull.resolve();

    await expect(editor).toContainText('切换后收到的云端正文');
    await editor.focus();
    await page.keyboard.insertText(`\n${editedAfterPull}\n`);
    await page.clock.fastForward(1_100);
    await expect.poll(() => readDiskText(page, switchedPath)).toContain(editedAfterPull);
    const saved = await readDiskText(page, switchedPath);
    expect(saved).toMatch(/^\uFEFF/);
    expect(saved).not.toMatch(/(?<!\r)\n/);

    await switchTo(dirtyPath);
    await expect(editor).toContainText(draft);
    await expect(page.locator('.status-save')).toContainText('文件已被外部修改');
    expect(await readDiskText(page, dirtyPath)).toBe(remoteDirty);
  } finally {
    releasePull.resolve();
  }
});

test('拉取等待字节时已落盘的新编辑不会被旧快照覆盖', async ({ page }) => {
  await configureAutoSync(page);
  const remote = '# 云端正文\n';
  const hash = createHash('sha256').update(remote).digest('hex');
  const savedDraft = '下载期间已落盘的本地编辑';
  const requestedDownload = Promise.withResolvers<void>();
  const releaseDownload = Promise.withResolvers<void>();
  await page.route('**/mock-sync/v1/sync/changes?**', (route) => route.fulfill({ json: {
    cursor: '1', hasMore: false,
    changes: [{
      documentId: dirtyPath, path: dirtyPath, attachmentHash: hash, deviceId: 'remote-device',
      operationId: 'remote-attachment', revision: 2, type: 'upsert', deleted: false,
    }],
  } }));
  await page.route(`**/mock-sync/v1/attachments/${hash}`, async (route) => {
    requestedDownload.resolve();
    await releaseDownload.promise;
    await route.fulfill({ body: remote, contentType: 'application/octet-stream' });
  });

  try {
    await page.goto('/');
    await page.locator('.tree-label', { hasText: '欢迎.md' }).click();
    const editor = page.locator('.cm-content');
    await expect(editor).toContainText('欢迎使用');
    await page.clock.fastForward(60_000);
    await requestedDownload.promise;
    await editor.focus();
    await page.keyboard.insertText(`\n${savedDraft}\n`);
    await page.clock.fastForward(1_100);
    await expect.poll(() => readDiskText(page, dirtyPath)).toContain(savedDraft);

    releaseDownload.resolve();
    await expect(page.locator('.toast')).toContainText('1 项待处理');
    expect(await readDiskText(page, dirtyPath)).toContain(savedDraft);
    await expect(editor).toContainText(savedDraft);
  } finally {
    releaseDownload.resolve();
  }
});
