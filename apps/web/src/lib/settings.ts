/**
 * 应用设置（基础体验，计划书 2.1）：localStorage 持久化的轻量偏好。
 * 仅存 UI 偏好；正文、历史、工作区元数据一律不落在这里。
 */

export interface AppSettings {
  editorFontSize: number;
  editorLineHeight: number;
  viewMode: 'source' | 'live' | 'split' | 'preview';
}

const KEY = 'md-editor.settings';

const DEFAULTS: AppSettings = {
  editorFontSize: 16,
  editorLineHeight: 1.7,
  viewMode: 'split',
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
      viewMode:
        parsed.viewMode === 'source' || parsed.viewMode === 'live' || parsed.viewMode === 'split' || parsed.viewMode === 'preview'
          ? parsed.viewMode
          : DEFAULTS.viewMode,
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

/** 应用到 CSS 变量（styles.css 的编辑器与预览共同消费）。 */
export function applySettings(settings: AppSettings): void {
  document.documentElement.style.setProperty('--editor-font-size', `${settings.editorFontSize}px`);
  document.documentElement.style.setProperty('--editor-line-height', String(settings.editorLineHeight));
}

// ---------- 同步设置（M4 客户端） ----------
// v0 简化：设备令牌保存在本机 localStorage；桌面版应迁移到系统凭据库
// （计划书 7.2），此处如实声明。

export interface SyncSettings {
  serverUrl: string;
  deviceName: string;
  deviceId: string;
  token: string;
  /** 上次成功同步时间（展示用） */
  lastSyncAt: number | null;
}

const SYNC_KEY = 'md-editor.sync';

export function loadSyncSettings(): SyncSettings | null {
  try {
    const raw = localStorage.getItem(SYNC_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SyncSettings>;
    if (typeof parsed.serverUrl !== 'string' || typeof parsed.token !== 'string' || typeof parsed.deviceId !== 'string') {
      return null;
    }
    return {
      serverUrl: parsed.serverUrl,
      deviceName: typeof parsed.deviceName === 'string' ? parsed.deviceName : '未命名设备',
      deviceId: parsed.deviceId,
      token: parsed.token,
      lastSyncAt: typeof parsed.lastSyncAt === 'number' ? parsed.lastSyncAt : null,
    };
  } catch {
    return null;
  }
}

export function saveSyncSettings(settings: SyncSettings): void {
  try {
    localStorage.setItem(SYNC_KEY, JSON.stringify(settings));
  } catch {
    // 写入失败不阻塞 UI
  }
}

export function clearSyncSettings(): void {
  try {
    localStorage.removeItem(SYNC_KEY);
  } catch {
    // 忽略
  }
}
