import { IndexedDbStorage, createBrowserWorkspace } from '@md/storage-browser';
import { WorkspaceService } from '@md/workspace-core';
import type { WorkspaceBootstrap } from '@md/storage-contracts';
import { registerCredentialStore } from './lib/credentials.js';
import {
  clearDirectoryHandle,
  createFileSystemAccessWorkspace,
  loadDirectoryHandle,
  saveDirectoryHandle,
  supportsFileSystemAccess,
  type DirectoryHandle,
} from '@md/storage-browser';

/** Tauri 2 运行时检测（@tauri-apps/api 注入的内部对象）。 */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * 凭据存储初始化（main.tsx 渲染前调用，先于 hydrateCredentials）：
 * Tauri 桌面注册 appDataDir 凭据文件实现；浏览器用默认 localStorage 实现。
 */
export async function initCredentials(): Promise<void> {
  if (isTauri()) {
    const { TauriCredentialStore } = await import('@md/storage-native');
    registerCredentialStore(new TauriCredentialStore());
  }
}

export interface StorageDescription {
  kind: 'browser' | 'native';
  /** 'local-directory' 表示 File System Access 授权的本地目录 */
  variant?: 'idb' | 'local-directory';
  displayName: string;
  /** 持久化申请结果（仅浏览器） */
  persisted: boolean | null;
}

export interface AppWorkspace {
  ws: WorkspaceService;
  info: StorageDescription;
}

export interface CancelledNative {
  cancelledNative: true;
}

/** 上次授权的本地目录权限已过期，需要用户重新授予。 */
export interface ReconnectOffer {
  reconnectOffer: string;
}

/** 浏览器缓存的应用私有元数据（与工作区数据分离）。 */
export interface BrowserPrefs {
  estimate: () => Promise<{ usage: number; quota: number } | null>;
}

let browserPrefs: BrowserPrefs | null = null;

/** 浏览器环境的存储占用探测（其他环境返回 null）。 */
export function getStorageEstimate(): Promise<{ usage: number; quota: number } | null> {
  return browserPrefs ? browserPrefs.estimate() : Promise.resolve(null);
}

/** 是否支持在浏览器中打开本地目录（Chromium 系能力）。 */
export function canOpenLocalDirectory(): boolean {
  return supportsFileSystemAccess();
}

/** 打开目录选择器并切换到本地目录工作区（成功后重载生效）。 */
export async function openLocalDirectory(beforeSwitch: () => Promise<boolean> = async () => true): Promise<'opened' | 'cancelled' | 'blocked'> {
  try {
    const { pickLocalDirectory } = await import('@md/storage-browser');
    const handle = await pickLocalDirectory();
    // 先获取用户手势所需的目录授权，再冲刷当前文稿；失败时不切换持久化目录。
    if (!await beforeSwitch()) return 'blocked';
    await saveDirectoryHandle(handle as FileSystemDirectoryHandle);
    window.location.reload();
    return 'opened';
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return 'cancelled';
    throw err;
  }
}

/** 重新授予上次目录的读写权限。 */
export async function reconnectLocalDirectory(dirName: string, beforeSwitch: () => Promise<boolean> = async () => true): Promise<'granted' | 'denied' | 'blocked'> {
  const { requestLocalDirectoryPermission } = await import('@md/storage-browser');
  const handle = await loadDirectoryHandle();
  if (!handle || handle.name !== dirName) return 'denied';
  const granted = await requestLocalDirectoryPermission(handle as DirectoryHandle);
  if (granted && !await beforeSwitch()) return 'blocked';
  if (granted) window.location.reload();
  return granted ? 'granted' : 'denied';
}

export async function forgetLocalDirectory(): Promise<void> {
  await clearDirectoryHandle();
}

/**
 * 平台引导：
 * 1. Tauri → 系统目录选择器（storage-native）；
 * 2. 浏览器 + 上次授权目录且权限仍有效 → 本地目录工作区；
 * 3. 其余 → 浏览器工作区（IndexedDB）。
 * 浏览器工作区为空时播种示例文档。
 */
export async function createAppWorkspace(): Promise<
  (AppWorkspace & { reconnectOffer?: string }) | CancelledNative
> {
  if (isTauri()) {
    const { createNativeWorkspace, WorkspaceCancelledError } = await import('@md/storage-native');
    let bootstrap: WorkspaceBootstrap;
    try {
      bootstrap = await createNativeWorkspace();
    } catch (err) {
      if (err instanceof WorkspaceCancelledError) {
        return { cancelledNative: true };
      }
      throw err;
    }
    const ws = new WorkspaceService(bootstrap.storage, bootstrap.metadata, '我的工作区');
    await ws.init();
    return {
      ws,
      info: { kind: 'native', displayName: bootstrap.storage.displayName, persisted: null },
    };
  }

  // 上次授权的本地目录：权限仍有效则直接使用
  if (supportsFileSystemAccess()) {
    const saved = await loadDirectoryHandle();
    if (saved) {
      const perm = (await saved.queryPermission?.({ mode: 'readwrite' })) ?? 'prompt';
      if (perm === 'granted') {
        const { storage, metadata } = await createFileSystemAccessWorkspace(saved);
        const ws = new WorkspaceService(storage, metadata, saved.name);
        await ws.init();
        return {
          ws,
          info: { kind: 'browser', variant: 'local-directory', displayName: storage.displayName, persisted: null },
        };
      }
      // 需要重新授予：先回退浏览器工作区，UI 提供「重新连接」入口
      const fallback = await browserWorkspace();
      return { ...fallback, reconnectOffer: saved.name };
    }
  }

  return browserWorkspace();
}

async function browserWorkspace(): Promise<AppWorkspace> {
  const bootstrap = await createBrowserWorkspace();
  const storage = bootstrap.storage as IndexedDbStorage;
  browserPrefs = { estimate: () => storage.estimate() };
  const ws = new WorkspaceService(bootstrap.storage, bootstrap.metadata, '我的工作区');
  await ws.init();
  return {
    ws,
    info: { kind: 'browser', variant: 'idb', displayName: storage.displayName, persisted: storage.storageInfo.persisted },
  };
}
