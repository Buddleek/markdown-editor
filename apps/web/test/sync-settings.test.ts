import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { getToken, hydrateCredentials } from '../src/lib/credentials.js';
import {
  clearSyncSettings, loadSyncSettings, markSyncCompleted, saveSyncSettings,
  setSyncWorkspace, watchSyncConnection, updateSyncPreferences,
} from '../src/lib/settings.js';

let values: Map<string, string>;
let failedKeys: Set<string>;

beforeEach(async () => {
  values = new Map<string, string>();
  failedKeys = new Set<string>();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (failedKeys.has('*') || failedKeys.has(key)) throw new DOMException('配额用尽', 'QuotaExceededError');
      values.set(key, value);
    },
    removeItem: (key: string) => {
      if (failedKeys.has('*') || failedKeys.has(key)) throw new DOMException('访问被拒绝', 'SecurityError');
      values.delete(key);
    },
  });
  clearSyncSettings();
  await hydrateCredentials();
  setSyncWorkspace('workspace-a');
});
afterEach(() => vi.unstubAllGlobals());

function connect() {
  saveSyncSettings({ serverUrl: 'https://sync.invalid', deviceId: 'device-a', deviceName: 'A', token: 'secret',
    lastSyncAt: null, autoSync: true, autoSyncIntervalMin: 5 });
  return loadSyncSettings()!;
}

describe('同步工作区授权', () => {
  it('切换到新工作区或回退存储时不沿用连接，并取消旧任务', () => {
    const original = connect();
    const watcher = watchSyncConnection(original);
    try {
      setSyncWorkspace('workspace-b');
      expect(loadSyncSettings()).toBeNull();
      expect(watcher.signal.aborted).toBe(true);
      expect(markSyncCompleted(original)).toBe(false);
      setSyncWorkspace('workspace-a');
      expect(loadSyncSettings()?.deviceId).toBe('device-a');
      expect(loadSyncSettings()?.lastSyncAt).toBeNull();
    } finally { watcher.dispose(); }
  });

  it('没有工作区授权的旧版配置只读且不会发起连接', () => {
    const legacy = JSON.stringify({ serverUrl: 'https://sync.invalid', deviceId: 'old', token: 'secret', autoSync: true });
    localStorage.setItem('md-editor.sync', legacy);
    expect(loadSyncSettings()).toBeNull();
    expect(localStorage.getItem('md-editor.sync')).toBe(legacy);
  });

  it('停用后的旧任务和偏好更新不能恢复连接', () => {
    const original = connect();
    clearSyncSettings();
    expect(markSyncCompleted(original)).toBe(false);
    updateSyncPreferences(original, { autoSync: true });
    expect(loadSyncSettings()).toBeNull();
    expect(localStorage.getItem('md-editor.secret.token')).toBeNull();
  });

  it.each(['*', 'md-editor.sync', 'md-editor.secret.token'])('底层可读但 %s 写失败时，切换连接仍使用配对的新令牌', (key) => {
    const original = connect();
    failedKeys.add(key);
    const watcher = watchSyncConnection(original);
    try {
      saveSyncSettings({ ...original, serverUrl: 'https://new-sync.invalid', deviceId: 'device-b', token: 'new-secret' });
      expect(loadSyncSettings()).toMatchObject({ serverUrl: 'https://new-sync.invalid', deviceId: 'device-b', token: 'new-secret' });
      expect(getToken()).toBe('new-secret');
      expect(watcher.signal.aborted).toBe(true);
    } finally { watcher.dispose(); }
  });

  it('偏好和同步时间写失败但仍可读时，本标签页立即采用新值', () => {
    const original = connect();
    failedKeys.add('*');
    updateSyncPreferences(original, { autoSync: false, autoSyncIntervalMin: 12 });
    expect(loadSyncSettings()).toMatchObject({ autoSync: false, autoSyncIntervalMin: 12 });
    expect(markSyncCompleted(original)).toBe(true);
    expect(loadSyncSettings()?.lastSyncAt).toEqual(expect.any(Number));
  });

  it('删除失败但旧配置和令牌仍可读时，停用后不能被旧任务恢复', () => {
    const original = connect();
    failedKeys.add('*');
    clearSyncSettings();
    expect(values.has('md-editor.sync')).toBe(true);
    expect(values.get('md-editor.secret.token')).toBe('secret');
    expect(loadSyncSettings()).toBeNull();
    expect(getToken()).toBeNull();
    expect(markSyncCompleted(original)).toBe(false);
    updateSyncPreferences(original, { autoSync: true });
    expect(loadSyncSettings()).toBeNull();
  });

  it('外部底层值变化即使尚未收到 storage 事件也会替代失败覆盖', () => {
    const original = connect();
    failedKeys.add('*');
    saveSyncSettings({ ...original, deviceId: 'failed-device', token: 'failed-secret' });
    values.set('md-editor.sync', JSON.stringify({ ...original, deviceId: 'external-device', token: '' }));
    values.set('md-editor.secret.token', 'external-secret');
    expect(loadSyncSettings()).toMatchObject({ deviceId: 'external-device', token: 'external-secret' });
  });

  it('storage 事件清除失败覆盖，即使外部最终恢复到了原始值', () => {
    const original = connect();
    failedKeys.add('*');
    saveSyncSettings({ ...original, deviceId: 'failed-device', token: 'failed-secret' });
    const failed = loadSyncSettings()!;
    const watcher = watchSyncConnection(failed);
    try {
      const event = new Event('storage');
      Object.defineProperty(event, 'key', { value: 'md-editor.sync' });
      window.dispatchEvent(event);
      expect(loadSyncSettings()).toMatchObject({ deviceId: original.deviceId, token: original.token });
      expect(watcher.signal.aborted).toBe(true);
    } finally { watcher.dispose(); }
  });

  it('成功持久化后清除旧失败覆盖，之后以共享存储为准', () => {
    const original = connect();
    failedKeys.add('*');
    saveSyncSettings({ ...original, deviceId: 'failed-device', token: 'failed-secret' });
    failedKeys.clear();
    saveSyncSettings({ ...original, deviceId: 'saved-device', token: 'saved-secret' });
    expect(values.get('md-editor.secret.token')).toBe('saved-secret');
    values.set('md-editor.sync', JSON.stringify({ ...original, token: '' }));
    values.set('md-editor.secret.token', original.token);
    expect(loadSyncSettings()).toMatchObject({ deviceId: original.deviceId, token: original.token });
  });
});
