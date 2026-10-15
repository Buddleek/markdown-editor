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
// 桌面应用数据目录凭据文件），不再与普通设置同存于本 JSON；旧版本遗留
// 在设置 JSON 里的令牌在读取时自动迁移。

import { clearToken, getToken, importLegacyToken, setToken } from './credentials.js';

export interface SyncSettings {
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
const SYNC_DEFAULT_INTERVAL = 5;

/** 解析结果缓存：useSyncExternalStore 需要稳定引用；save/clear 时更新并通知。 */
let cachedSync: SyncSettings | null | undefined;
const syncListeners = new Set<() => void>();

export function subscribeSyncSettings(listener: () => void): () => void {
  syncListeners.add(listener);
  return () => syncListeners.delete(listener);
}

function notifySyncChanged(): void {
  for (const l of syncListeners) l();
}

export function loadSyncSettings(): SyncSettings | null {
  if (cachedSync !== undefined) return cachedSync;
  try {
    const raw = localStorage.getItem(SYNC_KEY);
    if (!raw) {
      cachedSync = null;
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<SyncSettings>;
    if (typeof parsed.serverUrl !== 'string' || typeof parsed.deviceId !== 'string') {
      cachedSync = null;
      return null;
    }
    // 令牌：凭据存储为准；旧版本遗留在 JSON 里则迁移过去
    let token = getToken();
    if (typeof parsed.token === 'string' && parsed.token) {
      if (token !== parsed.token) importLegacyToken(parsed.token);
      token = parsed.token;
      delete (parsed as { token?: string }).token;
      try {
        localStorage.setItem(SYNC_KEY, JSON.stringify({ ...parsed, token: '' }));
      } catch {
        // 迁移重写失败不影响读取
      }
    }
    const settings: SyncSettings = {
      serverUrl: parsed.serverUrl,
      deviceName: typeof parsed.deviceName === 'string' ? parsed.deviceName : '未命名设备',
      deviceId: parsed.deviceId,
      token: token ?? '',
      lastSyncAt: typeof parsed.lastSyncAt === 'number' ? parsed.lastSyncAt : null,
      autoSync: parsed.autoSync === true,
      autoSyncIntervalMin: clamp(Number(parsed.autoSyncIntervalMin), 1, 60, SYNC_DEFAULT_INTERVAL),
    };
    cachedSync = settings;
    return settings;
  } catch {
    cachedSync = null;
    return null;
  }
}

export function saveSyncSettings(settings: SyncSettings): void {
  // 令牌入凭据存储；localStorage 只留非敏感字段（token 置空占位）
  if (settings.token) setToken(settings.token);
  cachedSync = { ...settings, token: settings.token };
  try {
    localStorage.setItem(SYNC_KEY, JSON.stringify({ ...settings, token: '' }));
  } catch {
    // 写入失败不阻塞 UI
  }
  notifySyncChanged();
}

export function clearSyncSettings(): void {
  cachedSync = null;
  clearToken();
  try {
    localStorage.removeItem(SYNC_KEY);
  } catch {
    // 忽略
  }
  notifySyncChanged();
}
