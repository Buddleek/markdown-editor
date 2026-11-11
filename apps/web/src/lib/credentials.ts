/**
 * 敏感值凭据存取（同步设备令牌、AI API 密钥；接口见 storage-contracts.CredentialStore）。
 *
 * 默认为浏览器实现（localStorage 按 key 分键）；Tauri 桌面由 bootstrap 在启动时
 * 注册 storage-native 的实现（appDataDir 凭据文件，后续可换系统凭据库）。
 * 生命周期：main.tsx 渲染前 await hydrateCredentials()，之后 getSecret()
 * 同步可用（loadSyncSettings 是同步接口，依赖这一点）。
 */

import type { CredentialStore } from '@md/storage-contracts';

/** 应用使用的机密键清单：水合按已知键拉取（接口无枚举能力）。 */
export const SECRET_KEYS = ['token', 'aiApiKey'] as const;
export type SecretKey = (typeof SECRET_KEYS)[number];

const LS_PREFIX = 'md-editor.secret.';
/** 旧版单令牌 localStorage 键（keyed 化之前）：token 读取兼容。 */
const LEGACY_TOKEN_KEY = 'md-editor.sync-token';
const browserFallback = new Map<string, { value: string | null; baseline: string | null | undefined }>();
let browserStorageWindow: Window | undefined;

function onBrowserStorageChanged(event: StorageEvent): void {
  if (event.key === null) browserFallback.clear();
  else browserFallback.delete(event.key);
  if (event.key === null || event.key === 'md-editor.sync' || event.key === LS_PREFIX + 'token' || event.key === LEGACY_TOKEN_KEY) {
    discardBrowserTokenFallback();
  }
}

function observeBrowserStorage(): void {
  if (typeof window === 'undefined' || browserStorageWindow === window) return;
  browserStorageWindow?.removeEventListener('storage', onBrowserStorageChanged);
  browserStorageWindow = window;
  window.addEventListener('storage', onBrowserStorageChanged);
}

function readBrowserValue(key: string): string | null {
  observeBrowserStorage();
  try {
    const stored = localStorage.getItem(key);
    const fallback = browserFallback.get(key);
    if (fallback?.baseline === stored) return fallback.value;
    browserFallback.delete(key);
    return stored;
  } catch (err) {
    if (browserFallback.has(key)) return browserFallback.get(key)!.value;
    throw err;
  }
}

function writeBrowserValue(key: string, value: string | null): void {
  observeBrowserStorage();
  let baseline: string | null | undefined;
  try { baseline = localStorage.getItem(key); } catch { /* 存储完全不可用 */ }
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    browserFallback.delete(key);
  } catch {
    browserFallback.set(key, { value, baseline });
  }
}

const browserStore: CredentialStore = {
  kind: 'browser',
  async load(key) {
    try {
      return readBrowserValue(LS_PREFIX + key) ?? (key === 'token' ? readBrowserValue(LEGACY_TOKEN_KEY) : null);
    } catch {
      return null;
    }
  },
  async save(key, value) {
    writeBrowserValue(LS_PREFIX + key, value);
    if (key === 'token') writeBrowserValue(LEGACY_TOKEN_KEY, null);
  },
  async remove(key) {
    writeBrowserValue(LS_PREFIX + key, null);
    if (key === 'token') writeBrowserValue(LEGACY_TOKEN_KEY, null);
  },
};

let store: CredentialStore = browserStore;
const cache = new Map<string, string>();
let hydrated = false;
let pendingNativeWrite = Promise.resolve();

/** 外部连接/令牌变化后放弃本标签页的失败覆盖；设置订阅者通知前也可调用。 */
export function discardBrowserTokenFallback(): void {
  if (store !== browserStore) return;
  browserFallback.delete(LS_PREFIX + 'token');
  browserFallback.delete(LEGACY_TOKEN_KEY);
  // 之后读取失败也不能从旧缓存恢复另一标签页已经撤销的令牌。
  cache.delete('token');
}

/** 平台引导时注册实现（bootstrap.ts 在 isTauri 时注入 storage-native 实现）。 */
export function registerCredentialStore(impl: CredentialStore): void {
  store = impl;
  hydrated = false; // 实现变更后需重新水合
  cache.clear();
}

/** 启动时把已知键加载进内存（main.tsx 渲染前 await；此后 getSecret 同步可用）。 */
export async function hydrateCredentials(): Promise<void> {
  cache.clear();
  for (const key of SECRET_KEYS) {
    const value = await store.load(key).catch(() => null);
    if (value !== null) cache.set(key, value);
  }
  hydrated = true;
}

export function credentialKind(): 'browser' | 'native' {
  return store.kind;
}

/** 同步读取机密（需先 hydrate；未 hydrate 时视为未设置）。 */
export function getSecret(key: SecretKey): string | null {
  return hydrated ? (cache.get(key) ?? null) : null;
}

function persistSecret(change: (target: CredentialStore) => Promise<void>): void {
  const target = store;
  if (target.kind === 'browser') {
    void change(target);
    return;
  }
  // Native credentials share a file. A disconnect must run after any queued save.
  pendingNativeWrite = pendingNativeWrite.then(() => change(target)).catch(() => undefined);
}

export function setSecret(key: SecretKey, value: string): void {
  if (value) cache.set(key, value);
  else cache.delete(key);
  persistSecret((target) => target.save(key, value));
}

export function removeSecret(key: SecretKey): void {
  cache.delete(key);
  persistSecret((target) => target.remove(key));
}

// ---------- 同步设备令牌（key='token' 的薄包装，存量调用方保持不变） ----------

export function getToken(): string | null {
  // Browser tabs share the persisted token but each has its own memory cache.
  if (store === browserStore && hydrated) {
    try {
      return readBrowserValue(LS_PREFIX + 'token') ?? readBrowserValue(LEGACY_TOKEN_KEY);
    } catch {
      // Storage unavailable: use the in-memory value.
    }
  }
  return getSecret('token');
}

export function setToken(token: string): void {
  setSecret('token', token);
}

export function clearToken(): void {
  removeSecret('token');
}
