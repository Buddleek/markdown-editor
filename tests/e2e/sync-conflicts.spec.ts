import { expect, test, type Page } from '@playwright/test';

const path = 'assets/conflict.bin';
const copy = 'assets/conflict (云端-1).bin';
const local = [0xff, 0x01, 0x02];
const cloud = [0xfe, 0x00, 0x81, 0x03];

async function disk(page: Page, file: string, bytes?: number[]): Promise<number[] | null> {
  return page.evaluate(async ({ file, bytes }) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('md-editor-workspace');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise<number[] | null>((resolve, reject) => {
        const tx = db.transaction('files', bytes ? 'readwrite' : 'readonly');
        const store = tx.objectStore('files');
        if (bytes) store.put({ path: file, bytes: new Uint8Array(bytes), size: bytes.length, mtimeMs: Date.now() });
        const get = store.get(file);
        tx.oncomplete = () => resolve(get.result ? [...get.result.bytes] : null);
        tx.onerror = () => reject(tx.error);
      });
    } finally { db.close(); }
  }, { file, bytes });
}

async function openConflict(page: Page) {
  await page.goto('/');
  await expect(page.locator('.tree-label', { hasText: '欢迎.md' })).toBeVisible();
  await disk(page, path, local);
  await disk(page, copy, cloud);
  await page.evaluate(async () => {
    const workspaceId = await new Promise<string>((resolve, reject) => {
      const open = indexedDB.open('md-editor-workspace');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const request = db.transaction('meta').objectStore('meta').get('sync-workspace-id');
        request.onsuccess = () => { db.close(); resolve(request.result); };
        request.onerror = () => { db.close(); reject(request.error); };
      };
    });
    localStorage.setItem('md-editor.sync', JSON.stringify({ workspaceId, serverUrl: 'https://unused.invalid', deviceId: 'test', token: 'test' }));
  });
  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '处理冲突副本（1）' }).click();
  const dialog = page.locator('.modal', { hasText: '同步冲突' });
  await expect(dialog.getByRole('button', { name: '采用云端版本' })).toBeEnabled();
  return dialog;
}

test('采用云端附件逐字节保留二进制内容', async ({ page }) => {
  const dialog = await openConflict(page);
  await dialog.getByRole('button', { name: '采用云端版本' }).click();
  await expect(dialog).toContainText('全部处理完成');
  expect(await disk(page, path)).toEqual(cloud);
  expect(await disk(page, copy)).toBeNull();
});

test('比较期间本地内容变化时不能采用旧云端结果覆盖', async ({ page }) => {
  const dialog = await openConflict(page);
  const newer = [0xff, 0x10, 0x20];
  await disk(page, path, newer);
  await dialog.getByRole('button', { name: '采用云端版本' }).click();
  await expect(page.locator('.toast', { hasText: '本地文件已变化' })).toBeVisible();
  expect(await disk(page, path)).toEqual(newer);
  expect(await disk(page, copy)).toEqual(cloud);
});

test('保留本地时不删除比较之后更新的云端副本', async ({ page }) => {
  const dialog = await openConflict(page);
  const newer = [0xfe, 0x40, 0x50];
  await disk(page, copy, newer);
  await dialog.getByRole('button', { name: '保留本地版本' }).click();
  await expect(page.locator('.toast', { hasText: '云端副本已变化' })).toBeVisible();
  expect(await disk(page, path)).toEqual(local);
  expect(await disk(page, copy)).toEqual(newer);
});
