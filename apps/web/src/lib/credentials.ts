/**
 * 同步设备令牌的凭据存取（P1#6，接口见 storage-contracts.CredentialStore）。
 *
 * 默认为浏览器实现（独立 localStorage 键）；Tauri 桌面由 bootstrap 在启动时
 * 注册 storage-native 的实现（appDataDir 凭据文件，后续可换系统凭据库）。
 * 生命周期：main.tsx 渲染前 await hydrateCredentials()，之后 getToken()
 * 同步可用（loadSyncSettings 是同步接口，依赖这一点）。
 */

import type { CredentialStore } from '@md/storage-contracts';

const LS_KEY = 'md-editor.sync-token';

const browserStore: CredentialStore = {
  kind: 'browser',
  async load() {
    try {
      return localStorage.getItem(LS_KEY);
    } catch {
      return null;
    }
  },
  async save(token) {
    try {
      localStorage.setItem(LS_KEY, token);
    } catch {
      // 隐私模式等写入失败不阻塞
    }
  },
  async remove() {
    try {
      localStorage.removeItem(LS_KEY);
    } catch {
      // 忽略
    }
  },
};

let store: CredentialStore = browserStore;
let cachedToken: string | null = null;
let hydrated = false;

/** 平台引导时注册实现（bootstrap.ts 在 isTauri 时注入 storage-native 实现）。 */
export function registerCredentialStore(impl: CredentialStore): void {
  store = impl;
  hydrated = false; // 实现变更后需重新水合
}

/** 启动时把凭据加载进内存（main.tsx 渲染前 await；此后 getToken 同步可用）。 */
export async function hydrateCredentials(): Promise<void> {
  cachedToken = await store.load().catch(() => null);
  hydrated = true;
}

export function credentialKind(): 'browser' | 'native' {
  return store.kind;
}

/** 同步读取当前令牌（需先 hydrate；未 hydrate 时视为未连接）。 */
export function getToken(): string | null {
  return hydrated ? cachedToken : null;
}

export function setToken(token: string): void {
  cachedToken = token;
  void store.save(token);
}

export function clearToken(): void {
  cachedToken = null;
  void store.remove();
}

/** 迁移辅助：旧版本把令牌放在设置 JSON 里，读取侧发现后转移到凭据存储。 */
export function importLegacyToken(token: string): void {
  setToken(token);
}
