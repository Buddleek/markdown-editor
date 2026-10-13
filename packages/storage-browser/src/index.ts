import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  ExternalChangeError,
  type MetadataStore,
  type StatInfo,
  type StorageProvider,
  type WorkspaceBootstrap,
} from '@md/storage-contracts';

interface WorkspaceDB extends DBSchema {
  files: {
    key: string;
    value: { path: string; bytes: Uint8Array; mtimeMs: number; size: number };
  };
  meta: {
    key: string;
    value: unknown;
  };
}

const DB_NAME = 'md-editor-workspace';
const DB_VERSION = 1;

export interface BrowserStorageInfo {
  /** navigator.storage.persist() 的申请结果；环境不支持时为 null */
  persisted: boolean | null;
  persistedRequested: boolean;
}

interface FileRow {
  path: string;
  bytes: Uint8Array;
  mtimeMs: number;
  size: number;
}

/**
 * 浏览器工作区（IndexedDB）。
 * 边界（计划书 5.4，须在界面明示）：
 * - 站点数据清理会删除整个工作区 → 应用须提供导出备份入口；
 * - 受配额与回收策略影响 → init 时申请持久化并探测配额；
 * - OPFS/可授权目录属增强能力，当前不承诺。
 */
export class IndexedDbStorage implements StorageProvider {
  readonly kind = 'browser' as const;
  readonly displayName = '浏览器工作区（IndexedDB）';
  private readonly dbPromise: Promise<IDBPDatabase<WorkspaceDB>>;

  readonly storageInfo: BrowserStorageInfo = { persisted: null, persistedRequested: false };

  constructor() {
    this.dbPromise = openDB<WorkspaceDB>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'path' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      },
    });
  }

  private async db(): Promise<IDBPDatabase<WorkspaceDB>> {
    return this.dbPromise;
  }

  async init(): Promise<void> {
    await this.db();
    const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
    if (storage?.persist) {
      this.storageInfo.persistedRequested = true;
      try {
        this.storageInfo.persisted = await storage.persist();
      } catch {
        this.storageInfo.persisted = null;
      }
    }
  }

  /** 配额与占用估计（环境不支持时返回 null）。 */
  async estimate(): Promise<{ usage: number; quota: number } | null> {
    try {
      const est = await navigator.storage?.estimate?.();
      if (!est) return null;
      return { usage: est.usage ?? 0, quota: est.quota ?? 0 };
    } catch {
      return null;
    }
  }

  private async allRows(): Promise<FileRow[]> {
    return (await (await this.db()).getAll('files')) as FileRow[];
  }

  async list(): Promise<StatInfo[]> {
    const rows = await this.allRows();
    return rows.map((r) => ({ path: r.path, kind: 'file' as const, size: r.size, mtimeMs: r.mtimeMs }));
  }

  async read(path: string): Promise<Uint8Array> {
    const row = await (await this.db()).get('files', path);
    if (!row) throw new Error(`文件不存在：${path}`);
    return row.bytes;
  }

  async write(
    path: string,
    bytes: Uint8Array,
    opts?: { expectedMtimeMs?: number },
  ): Promise<{ mtimeMs: number; size: number }> {
    const db = await this.db();
    const prev = await db.get('files', path);
    if (prev && opts?.expectedMtimeMs !== undefined && prev.mtimeMs !== opts.expectedMtimeMs) {
      throw new ExternalChangeError(path);
    }
    const mtimeMs = Date.now();
    await db.put('files', { path, bytes, mtimeMs, size: bytes.byteLength });
    return { mtimeMs, size: bytes.byteLength };
  }

  async rename(from: string, to: string): Promise<void> {
    const db = await this.db();
    const row = await db.get('files', from);
    if (!row) throw new Error(`文件不存在：${from}`);
    if (await db.get('files', to)) throw new Error(`目标已存在：${to}`);
    await db.delete('files', from);
    await db.put('files', { ...row, path: to });
  }

  async remove(path: string, opts?: { recursive?: boolean }): Promise<void> {
    const db = await this.db();
    if (await db.get('files', path)) {
      await db.delete('files', path);
      return;
    }
    if (!opts?.recursive) throw new Error(`文件不存在：${path}`);
    const keys = (await db.getAllKeys('files')).filter((k) => k.startsWith(`${path}/`));
    for (const k of keys) await db.delete('files', k);
  }
}

export class IndexedDbMetadata implements MetadataStore {
  constructor(private readonly dbPromise: Promise<IDBPDatabase<WorkspaceDB>>) {}

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return (await (await this.dbPromise).get('meta', key)) as T | undefined;
  }

  async set(key: string, value: unknown): Promise<void> {
    await (await this.dbPromise).put('meta', value, key);
  }

  async delete(key: string): Promise<void> {
    await (await this.dbPromise).delete('meta', key);
  }

  async keys(prefix?: string): Promise<string[]> {
    const all = (await (await this.dbPromise).getAllKeys('meta')) as string[];
    return prefix ? all.filter((k) => k.startsWith(prefix)) : [...all];
  }
}

/** 浏览器工作区引导（watch 不支持：浏览器内无外部编辑者）。 */
export async function createBrowserWorkspace(): Promise<WorkspaceBootstrap & { storage: IndexedDbStorage }> {
  const storage = new IndexedDbStorage();
  const metadata = new IndexedDbMetadata(storage['dbPromise'] as Promise<IDBPDatabase<WorkspaceDB>>);
  await storage.init();
  return { storage, metadata };
}

export * from './fsa.js';
