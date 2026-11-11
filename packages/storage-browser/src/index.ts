import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  ExternalChangeError,
  type MetadataStore,
  type ReadResult,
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

  /** CR04：单条记录即同一快照（bytes 与 mtimeMs 原子可得）。 */
  async readWithStat(path: string): Promise<ReadResult> {
    const row = await (await this.db()).get('files', path);
    if (!row) throw new Error(`文件不存在：${path}`);
    return { bytes: row.bytes, mtimeMs: row.mtimeMs, size: row.size };
  }

  async write(
    path: string,
    bytes: Uint8Array,
    opts?: { expectedMtimeMs?: number },
  ): Promise<{ mtimeMs: number; size: number }> {
    const db = await this.db();
    // 校验与写入同一事务：分事务时两个标签页可双双通过 mtime 校验互相覆盖
    const tx = db.transaction('files', 'readwrite');
    const prev = await tx.store.get(path);
    if (opts?.expectedMtimeMs !== undefined && (!prev || prev.mtimeMs !== opts.expectedMtimeMs)) {
      throw new ExternalChangeError(path);
    }
    // 即使两次写入发生在同一毫秒，后续乐观并发校验也能区分版本。
    const mtimeMs = Math.max(Date.now(), (prev?.mtimeMs ?? -1) + 1);
    await tx.store.put({ path, bytes, mtimeMs, size: bytes.byteLength });
    await tx.done;
    return { mtimeMs, size: bytes.byteLength };
  }

  async rename(from: string, to: string): Promise<void> {
    const db = await this.db();
    // 单事务内完成「读-删-写」：中途崩溃不会丢文件
    const tx = db.transaction('files', 'readwrite');
    const row = await tx.store.get(from);
    if (!row) throw new Error(`文件不存在：${from}`);
    if (await tx.store.get(to)) throw new Error(`目标已存在：${to}`);
    await tx.store.delete(from);
    await tx.store.put({ ...row, path: to });
    await tx.done;
  }

  async remove(path: string, opts?: { recursive?: boolean }): Promise<void> {
    const db = await this.db();
    const tx = db.transaction('files', 'readwrite');
    if (await tx.store.get(path)) {
      await tx.store.delete(path);
      await tx.done;
      return;
    }
    if (!opts?.recursive) throw new Error(`文件不存在：${path}`);
    const keys = (await tx.store.getAllKeys()).filter((k) => k.startsWith(`${path}/`));
    for (const k of keys) await tx.store.delete(k);
    await tx.done;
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

  async update<T>(key: string, mutate: (current: T | undefined) => T): Promise<void> {
    const tx = (await this.dbPromise).transaction('meta', 'readwrite');
    // tx.done 可能在更新函数抛错后拒绝，提前接住并仍将原错误返回调用方。
    const done = tx.done;
    void done.catch(() => undefined);
    try {
      const current = await tx.store.get(key) as T | undefined;
      await tx.store.put(mutate(current), key);
      await done;
    } catch (err) {
      try { tx.abort(); } catch { /* 已完成的事务无需再 abort */ }
      throw err;
    }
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
