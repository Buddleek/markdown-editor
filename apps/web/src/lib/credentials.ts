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

const browserStore: CredentialStore = {
  kind: 'browser',
  async load(key) {
    try {
      return localStorage.getItem(LS_PREFIX + key) ?? (key === 'token' ? localStorage.getItem(LEGACY_TOKEN_KEY) : null);
    } catch {
      return null;
    }
  },
  async save(key, value) {
    try {
      localStorage.setItem(LS_PREFIX + key, value);
      if (key === 'token' && localStorage.getItem(LEGACY_TOKEN_KEY) !== null) {
        localStorage.removeItem(LEGACY_TOKEN_KEY); // 迁移到分键存储
      }
    } catch {
      // 隐私模式等写入失败不阻塞
    }
  },
  async remove(key) {
    try {
      localStorage.removeItem(LS_PREFIX + key);
    } catch {
      // 忽略
    }
  },
};

let store: CredentialStore = browserStore;
const cache = new Map<string, string>();
let hydrated = false;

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

export function setSecret(key: SecretKey, value: string): void {
  if (value) cache.set(key, value);
  else cache.delete(key);
  void store.save(key, value);
}

export function removeSecret(key: SecretKey): void {
  cache.delete(key);
  void store.remove(key);
}

// ---------- 同步设备令牌（key='token' 的薄包装，存量调用方保持不变） ----------

export function getToken(): string | null {
  return getSecret('token');
}

export function setToken(token: string): void {
  setSecret('token', token);
}

export function clearToken(): void {
  removeSecret('token');
}

/** 迁移辅助：旧版本把令牌放在设置 JSON 里，读取侧发现后转移到凭据存储。 */
export function importLegacyToken(token: string): void {
  setToken(token);
}
