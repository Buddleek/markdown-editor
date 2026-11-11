import { expect, test, type BrowserContext, type Page } from '@playwright/test';

const serverUrl = '/test-sync';
const changesPath = `${serverUrl}/v1/sync/changes`;
const token = 'test-sync-token';

async function holdSyncPull(context: BrowserContext) {
  let notifyPull!: () => void;
  let releasePull!: () => void;
  const pullStarted = new Promise<void>((resolve) => { notifyPull = resolve; });
  const respond = new Promise<void>((resolve) => { releasePull = resolve; });
  await context.route(`**${serverUrl}/v1/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/devices/register')) {
      await route.fulfill({ json: { deviceId: 'test-device', token } });
    } else if (route.request().headers().authorization !== `Bearer ${token}`) {
      await route.fulfill({ status: 401, json: { message: 'test token missing' } });
    } else if (path.endsWith('/sync/operations')) {
      const { operationId } = route.request().postDataJSON();
      await route.fulfill({ json: { operationId, status: 'applied', revision: 1 } });
    } else if (path === changesPath) {
      notifyPull();
      await respond;
      await route.fulfill({ json: { changes: [], cursor: '1', hasMore: false } });
    } else {
      await route.abort();
    }
  });
  return { pullStarted, releasePull };
}

async function openSettings(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
}

async function connect(page: Page): Promise<void> {
  await openSettings(page);
  await page.locator('#sync-url').fill(serverUrl);
  await page.getByRole('button', { name: '连接并注册设备' }).click();
  await expect(page.getByRole('button', { name: '立即同步' })).toBeEnabled();
}

async function expectDisconnected(page: Page): Promise<void> {
  await expect(page.getByRole('button', { name: '连接并注册设备' })).toBeVisible();
  const stored = await page.evaluate(() => ({
    settings: localStorage.getItem('md-editor.sync'),
    token: localStorage.getItem('md-editor.secret.token'),
  }));
  expect(stored).toEqual({ settings: null, token: null });
}

test('停用同步会取消手动同步，完成回调不能恢复令牌', async ({ context, page }) => {
  const pull = await holdSyncPull(context);
  try {
    await connect(page);
    await page.getByRole('button', { name: '立即同步' }).click();
    await pull.pullStarted;
    const cancelled = page.waitForEvent('requestfailed', (req) => new URL(req.url()).pathname === changesPath);
    await page.getByRole('button', { name: '停用同步' }).click();
    await cancelled;
    pull.releasePull();
    // 同步操作的 finally 结束后才可以重新连接。
    await expect(page.getByRole('button', { name: '连接并注册设备' })).toBeEnabled();
    await expectDisconnected(page);
  } finally {
    pull.releasePull();
  }
});

test('另一标签页停用同步会取消正在运行的自动同步', async ({ context, page }) => {
  const pull = await holdSyncPull(context);
  try {
    await page.clock.install();
    await connect(page);
    await page.locator('#auto-sync').check();
    await page.locator('#auto-sync-interval').fill('1');

    const second = await context.newPage();
    await openSettings(second);
    await expect(second.locator('#auto-sync-interval')).toHaveValue('1');

    await page.clock.fastForward(60_000);
    await pull.pullStarted;
    const cancelled = page.waitForEvent('requestfailed', (req) => new URL(req.url()).pathname === changesPath);
    await second.getByRole('button', { name: '停用同步' }).click();
    await cancelled;
    pull.releasePull();
    await expectDisconnected(page);
    await expectDisconnected(second);
  } finally {
    pull.releasePull();
  }
});

test('同步完成时保留等待期间更新的自动同步设置', async ({ context, page }) => {
  const pull = await holdSyncPull(context);
  try {
    await connect(page);
    await page.getByRole('button', { name: '立即同步' }).click();
    await pull.pullStarted;

    await page.locator('#auto-sync').check();
    await page.locator('#auto-sync-interval').fill('7');
    pull.releasePull();

    await expect(page.getByText(/上次同步 /)).toBeVisible();
    await expect(page.locator('#auto-sync')).toBeChecked();
    await expect(page.locator('#auto-sync-interval')).toHaveValue('7');
    await openSettings(page);
    await expect(page.getByText(/上次同步 /)).toBeVisible();
    await expect(page.locator('#auto-sync-interval')).toHaveValue('7');
  } finally {
    pull.releasePull();
  }
});

test('旧版未绑定工作区的连接必须显式重新连接', async ({ context, page }) => {
  const pull = await holdSyncPull(context);
  const legacyConfig = JSON.stringify({ serverUrl, deviceId: 'test-device', token });
  try {
    await page.addInitScript((config) => localStorage.setItem('md-editor.sync', config), legacyConfig);
    await openSettings(page);
    await expect(page.getByRole('button', { name: '连接并注册设备' })).toBeVisible();
    await expect(page.getByRole('button', { name: '立即同步' })).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('md-editor.sync'))).toBe(legacyConfig);
    await page.locator('#sync-url').fill(serverUrl);
    await page.getByRole('button', { name: '连接并注册设备' }).click();
    await page.getByRole('button', { name: '立即同步' }).click();
    await pull.pullStarted;
    pull.releasePull();
    await expect(page.getByText(/上次同步 /)).toBeVisible();
    const stored = await page.evaluate(() => ({
      settings: localStorage.getItem('md-editor.sync'),
      token: localStorage.getItem('md-editor.secret.token'),
    }));
    expect(JSON.parse(stored.settings!).workspaceId).toEqual(expect.any(String));
    expect(stored.token).toBe(token);
    await page.getByRole('button', { name: '停用同步' }).click();
    await expectDisconnected(page);
  } finally {
    pull.releasePull();
  }
});
