/**
 * 应用设置（基础体验，计划书 2.1）：localStorage 持久化的轻量偏好。
 * 仅存 UI 偏好；正文、历史、工作区元数据一律不落在这里。
 */

export interface AppSettings {
  editorFontSize: number;
  editorLineHeight: number;
}

const KEY = 'md-editor.settings';

const DEFAULTS: AppSettings = {
  editorFontSize: 16,
  editorLineHeight: 1.7,
};

function clamp(n: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULTS };
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      editorFontSize: clamp(Number(parsed.editorFontSize), 12, 24, DEFAULTS.editorFontSize),
      editorLineHeight: clamp(Number(parsed.editorLineHeight), 1.4, 2.4, DEFAULTS.editorLineHeight),
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(settings: Partial<AppSettings>): AppSettings {
  const next = { ...loadSettings(), ...settings };
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // 隐私模式等场景下写入失败不阻塞 UI
  }
  return next;
}

/** 应用到 CSS 变量（styles.css 的编辑器消费）。 */
export function applySettings(settings: AppSettings): void {
  document.documentElement.style.setProperty('--editor-font-size', `${settings.editorFontSize}px`);
  document.documentElement.style.setProperty('--editor-line-height', String(settings.editorLineHeight));
}

// ---------- AI 设置（v1.x，默认关闭：endpoint 与 model 均配置后才可用） ----------
// API 密钥属敏感值，经凭据存储（credentials.ts，key='aiApiKey'），
// 不落在本 JSON 里。AI 默认不发送任何内容：每次调用前都有显式授权。

import { getSecret, removeSecret, setSecret } from './credentials.js';

export interface AiSettings {
  /** OpenAI 兼容服务根地址或完整 chat/completions 地址 */
  endpoint: string;
  model: string;
}

const AI_SETTINGS_KEY = 'md-editor.ai';

export function loadAiSettings(): AiSettings {
  try {
    const raw = localStorage.getItem(AI_SETTINGS_KEY);
    if (!raw) return { endpoint: '', model: '' };
    const parsed = JSON.parse(raw) as Partial<AiSettings>;
    return {
      endpoint: typeof parsed.endpoint === 'string' ? parsed.endpoint : '',
      model: typeof parsed.model === 'string' ? parsed.model : '',
    };
  } catch {
    return { endpoint: '', model: '' };
  }
}

export function saveAiSettings(settings: AiSettings): void {
  try {
    localStorage.setItem(AI_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // 写入失败不阻塞
  }
}

export function getAiApiKey(): string {
  return getSecret('aiApiKey') ?? '';
}

export function setAiApiKey(key: string): void {
  if (key) setSecret('aiApiKey', key);
  else removeSecret('aiApiKey');
}

/** AI 是否已配置（默认关闭：缺一项即视为未启用）。 */
export function isAiConfigured(): boolean {
  const s = loadAiSettings();
  return s.endpoint.trim() !== '' && s.model.trim() !== '';
}

// ---------- 同步设置（M4 客户端） ----------
// 设备令牌经 credentials.ts 凭据存储保存（浏览器 localStorage 独立键 /
// 桌面应用数据目录凭据文件）；旧版 JSON 内联令牌继续可读，停用时随配置清除。

import { clearToken, discardBrowserTokenFallback, getToken, setToken } from './credentials.js';

export interface SyncSettings {
  /** 连接只授权给这个本地工作区。旧版未绑定配置需要重新连接。 */
  workspaceId?: string;
  serverUrl: string;
  deviceName: string;
  deviceId: string;
  token: string;
  /** 上次成功同步时间（展示用） */
  lastSyncAt: number | null;
  /** 自动后台同步（M4）：关闭时仅手动「立即同步」 */
  autoSync: boolean;
  /** 自动同步间隔（分钟，1–60） */
  autoSyncIntervalMin: number;
}

const SYNC_KEY = 'md-editor.sync';
// 这些记录附属于连接。更新偏好或完成同步时不会重新写入连接。
const SYNC_COMPLETION_KEY = 'md-editor.sync.last-success';
const SYNC_PREFERENCES_KEY = 'md-editor.sync.preferences';
const SYNC_DEFAULT_INTERVAL = 5;

type SyncIdentity = Pick<SyncSettings, 'serverUrl' | 'deviceId' | 'workspaceId'>;
let activeWorkspaceId: string | null = null;

export function setSyncWorkspace(id: string): void {
  activeWorkspaceId = id;
  cachedSync = undefined;
  notifySyncChanged();
}
type SyncPreferences = Pick<SyncSettings, 'autoSync' | 'autoSyncIntervalMin'>;
type SyncCompletion = SyncIdentity & { lastSyncAt: number };

// useSyncExternalStore 需要稳定引用。对照存储快照读取，避免使用其他标签页已停用的连接。
let cachedSync: {
  config: string | null;
  completion: string | null;
  preferences: string | null;
  token: string | null;
  value: SyncSettings | null;
} | undefined;
const syncStorageFallback = new Map<string, { value: string | null; baseline: string | null | undefined }>();
const syncListeners = new Set<() => void>();
let syncStorageWindow: Window | undefined;

function observeSyncStorage(): void {
  if (typeof window === 'undefined' || syncStorageWindow === window) return;
  syncStorageWindow?.removeEventListener('storage', onSyncStorageChanged);
  syncStorageWindow = window;
  window.addEventListener('storage', onSyncStorageChanged);
}

function readSyncStorage(key: string): string | null {
  observeSyncStorage();
  try {
    const stored = localStorage.getItem(key);
    const fallback = syncStorageFallback.get(key);
    if (fallback?.baseline === stored) return fallback.value;
    // 其他标签页已改变底层值，旧的写失败覆盖不能继续压住该变更。
    syncStorageFallback.delete(key);
    return stored;
  } catch {
    return syncStorageFallback.get(key)?.value ?? null;
  }
}

function writeSyncStorage(key: string, value: string | null): void {
  observeSyncStorage();
  let baseline: string | null | undefined;
  try { baseline = localStorage.getItem(key); } catch { /* 存储完全不可用 */ }
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    syncStorageFallback.delete(key);
  } catch {
    // 配额用尽时通常仍可读取，只有底层值保持不变才使用本标签页覆盖。
    syncStorageFallback.set(key, { value, baseline });
  }
}

function onSyncStorageChanged(event: StorageEvent): void {
  const tokenChanged = event.key === 'md-editor.secret.token' || event.key === 'md-editor.sync-token';
  if (event.key === null) syncStorageFallback.clear();
  else syncStorageFallback.delete(event.key);
  // 连接与令牌成对读取；另一标签页换令牌时也不能继续使用失败的旧连接覆盖。
  if (tokenChanged) syncStorageFallback.delete(SYNC_KEY);
  if (event.key === null || tokenChanged || event.key === SYNC_KEY) discardBrowserTokenFallback();
  if (event.key === null || tokenChanged || event.key === SYNC_KEY || event.key === SYNC_COMPLETION_KEY || event.key === SYNC_PREFERENCES_KEY) {
    notifySyncChanged();
  }
}

export function subscribeSyncSettings(listener: () => void): () => void {
  observeSyncStorage();
  syncListeners.add(listener);
  return () => { syncListeners.delete(listener); };
}

function notifySyncChanged(): void {
  for (const l of syncListeners) l();
}

function sameSyncIdentity(current: SyncIdentity, expected: SyncIdentity): boolean {
  return current.serverUrl === expected.serverUrl && current.deviceId === expected.deviceId && current.workspaceId === expected.workspaceId;
}

function matchingSyncSettings(expected: SyncSettings): SyncSettings | null {
  const current = loadSyncSettings();
  return current && sameSyncIdentity(current, expected) && current.token === expected.token ? current : null;
}

function readSyncRecord<T>(raw: string | null, identity: SyncIdentity): Partial<T> | null {
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as (SyncIdentity & Partial<T>) | null;
    return record && sameSyncIdentity(record, identity) ? record : null;
  } catch {
    return null;
  }
}

export function loadSyncSettings(): SyncSettings | null {
  const config = readSyncStorage(SYNC_KEY);
  const completion = readSyncStorage(SYNC_COMPLETION_KEY);
  const preferences = readSyncStorage(SYNC_PREFERENCES_KEY);
  const storedToken = getToken();
  if (cachedSync?.config === config && cachedSync.completion === completion
      && cachedSync.preferences === preferences && cachedSync.token === storedToken) {
    return cachedSync.value;
  }
  let value: SyncSettings | null = null;
  try {
    const parsed = config ? (JSON.parse(config) as Partial<SyncSettings>) : null;
    if (parsed && activeWorkspaceId && parsed.workspaceId === activeWorkspaceId && typeof parsed.serverUrl === 'string' && typeof parsed.deviceId === 'string') {
      // 读取旧配置时保持只读，以免在另一个标签页停用后重建连接。
      const token = typeof parsed.token === 'string' && parsed.token ? parsed.token : storedToken;
      const identity = { serverUrl: parsed.serverUrl, deviceId: parsed.deviceId, workspaceId: activeWorkspaceId };
      if (token) {
        const lastSyncAt = readSyncRecord<SyncCompletion>(completion, identity)?.lastSyncAt ?? parsed.lastSyncAt;
        const prefs = readSyncRecord<SyncPreferences>(preferences, identity) ?? parsed;
        value = {
          ...identity,
          deviceName: typeof parsed.deviceName === 'string' ? parsed.deviceName : '未命名设备',
          token,
          lastSyncAt: typeof lastSyncAt === 'number' ? lastSyncAt : null,
          autoSync: prefs.autoSync === true,
          autoSyncIntervalMin: clamp(Number(prefs.autoSyncIntervalMin), 1, 60, SYNC_DEFAULT_INTERVAL),
        };
      }
    }
  } catch {
    // 无法读取的配置视为未连接。
  }
  cachedSync = { config, completion, preferences, token: storedToken, value };
  return value;
}

export function saveSyncSettings(settings: SyncSettings): void {
  if (!activeWorkspaceId) throw new Error('请先打开工作区再连接同步');
  // 令牌入凭据存储；localStorage 只留非敏感字段（token 置空占位）
  setToken(settings.token);
  writeSyncStorage(SYNC_KEY, JSON.stringify({ ...settings, workspaceId: activeWorkspaceId, token: '' }));
  notifySyncChanged();
}

export function updateSyncPreferences(expected: SyncSettings, patch: Partial<SyncPreferences>): void {
  const current = matchingSyncSettings(expected);
  if (!current) return;
  const { serverUrl, deviceId, workspaceId, autoSync, autoSyncIntervalMin } = current;
  writeSyncStorage(SYNC_PREFERENCES_KEY, JSON.stringify({ serverUrl, deviceId, workspaceId, autoSync, autoSyncIntervalMin, ...patch }));
  notifySyncChanged();
}

/** 同步完成只写时间记录。即使另一标签页同时停用，旧任务也无法恢复连接或令牌。 */
export function markSyncCompleted(expected: SyncSettings): boolean {
  if (!matchingSyncSettings(expected)) return false;
  const { serverUrl, deviceId, workspaceId } = expected;
  const completion: SyncCompletion = { serverUrl, deviceId, workspaceId, lastSyncAt: Date.now() };
  writeSyncStorage(SYNC_COMPLETION_KEY, JSON.stringify(completion));
  notifySyncChanged();
  return true;
}

export function watchSyncConnection(expected: SyncSettings) {
  const controller = new AbortController();
  const check = () => {
    if (!matchingSyncSettings(expected)) controller.abort();
  };
  const dispose = subscribeSyncSettings(check);
  check();
  return {
    signal: controller.signal,
    throwIfAborted() {
      check();
      controller.signal.throwIfAborted();
    },
    dispose,
  };
}

export function clearSyncSettings(): void {
  writeSyncStorage(SYNC_KEY, null);
  writeSyncStorage(SYNC_COMPLETION_KEY, null);
  writeSyncStorage(SYNC_PREFERENCES_KEY, null);
  clearToken();
  notifySyncChanged();
}
