import { IndexedDbStorage, createBrowserWorkspace } from '@md/storage-browser';
import { WorkspaceService } from '@md/workspace-core';
import type { WorkspaceBootstrap } from '@md/storage-contracts';

/** Tauri 2 运行时检测（@tauri-apps/api 注入的内部对象）。 */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export interface StorageDescription {
  kind: 'browser' | 'native';
  displayName: string;
  /** 持久化申请结果（仅浏览器） */
  persisted: boolean | null;
}

export interface AppWorkspace {
  ws: WorkspaceService;
  info: StorageDescription;
}

/** 浏览器环境的存储占用探测（Tauri 环境返回 null）。 */
let browserEstimate: (() => Promise<{ usage: number; quota: number } | null>) | null = null;

export function getStorageEstimate(): Promise<{ usage: number; quota: number } | null> {
  return browserEstimate ? browserEstimate() : Promise.resolve(null);
}

export interface CancelledNative {
  cancelledNative: true;
}

/**
 * 平台引导：Tauri 环境走本地目录（用户显式授权），否则浏览器工作区。
 * 原生实现通过动态 import 隔离，浏览器构建不会载入 Tauri 依赖。
 */
export async function createAppWorkspace(): Promise<AppWorkspace | CancelledNative> {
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

  const bootstrap = await createBrowserWorkspace();
  const storage = bootstrap.storage as IndexedDbStorage;
  browserEstimate = () => storage.estimate();
  const ws = new WorkspaceService(bootstrap.storage, bootstrap.metadata, '我的工作区');
  await ws.init();
  return {
    ws,
    info: { kind: 'browser', displayName: storage.displayName, persisted: storage.storageInfo.persisted },
  };
}

/** Tauri 下用户取消后重新发起目录选择。 */
export async function retryNativeWorkspace(): Promise<AppWorkspace | CancelledNative> {
  return createAppWorkspace();
}
