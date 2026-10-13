import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  ExternalChangeError,
  type MetadataStore,
  type StatInfo,
  type StorageProvider,
} from '@md/storage-contracts';

/**
 * Web 可授权目录存储（计划书 1.3 增强能力 / 5.4）：
 * 通过 File System Access API 直接打开用户显式授权的本地目录，
 * 与桌面体验靠拢。边界（须在界面如实提示）：
 * - 仅 Chromium 系浏览器支持（能力检测 showDirectoryPicker）；
 * - 授权在重开后需重新授予（浏览器策略），句柄本身可持久化；
 * - rename 为「读-写-删」，非原子（API 无原生 rename）；
 * - watch 不可用（无外部修改通知，写前 mtime 比对兜底）。
 */

/** values() 异步迭代器与权限查询尚未进入 lib.dom，做最小结构化声明。 */
export interface DirectoryHandle extends FileSystemDirectoryHandle {
  values(): AsyncIterableIterator<FileSystemHandle>;
  queryPermission?(desc: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission?(desc: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
}

export function supportsFileSystemAccess(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
}

/** 请求（或重新请求）目录读写权限；用户拒绝返回 false。 */
export async function requestLocalDirectoryPermission(handle: DirectoryHandle): Promise<boolean> {
  if (!handle.requestPermission) return false;
  try {
    return (await handle.requestPermission({ mode: 'readwrite' })) === 'granted';
  } catch {
    return false;
  }
}

/** 打开系统目录选择器（用户取消抛出 WorkspaceCancelledError 语义由调用方处理）。 */
export async function pickLocalDirectory(): Promise<DirectoryHandle> {
  const picker = (window as unknown as {
    showDirectoryPicker?: (options?: { mode?: 'read' | 'readwrite' }) => Promise<DirectoryHandle>;
  }).showDirectoryPicker;
  if (!picker) throw new Error('当前浏览器不支持打开本地目录（需要 Chromium 系浏览器）');
  return picker({ mode: 'readwrite' });
}

export class FileSystemAccessStorage implements StorageProvider {
  readonly kind = 'browser' as const;
  readonly displayName: string;

  private static readonly MAX_ENTRIES = 5000;
  private static readonly SKIP_DIRS = new Set(['.git', 'node_modules']);

  constructor(private readonly root: DirectoryHandle) {
    this.displayName = `本地目录：${root.name}`;
  }

  async init(): Promise<void> {
    // 目录句柄在构造时已就绪；权限校验在引导层完成
  }

  /** 逐级定位目录句柄；create=true 时自动创建缺失目录。 */
  private async dir(path: string, create = false): Promise<DirectoryHandle> {
    let cur: DirectoryHandle = this.root;
    if (!path) return cur;
    for (const seg of path.split('/')) {
      cur = (await cur.getDirectoryHandle(seg, { create })) as DirectoryHandle;
    }
    return cur;
  }

  private async walk(
    dir: DirectoryHandle,
    prefix: string,
    out: StatInfo[],
    budget: { left: number },
  ): Promise<void> {
    for await (const entry of dir.values()) {
      if (budget.left <= 0) return;
      budget.left -= 1;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.kind === 'directory') {
        out.push({ path: rel, kind: 'dir' });
        if (!FileSystemAccessStorage.SKIP_DIRS.has(entry.name)) {
          await this.walk(entry as DirectoryHandle, rel, out, budget);
        }
      } else {
        const file = await (entry as FileSystemFileHandle).getFile();
        out.push({ path: rel, kind: 'file', size: file.size, mtimeMs: file.lastModified });
      }
    }
  }

  async list(): Promise<StatInfo[]> {
    const out: StatInfo[] = [];
    await this.walk(this.root, '', out, { left: FileSystemAccessStorage.MAX_ENTRIES });
    return out;
  }

  async read(path: string): Promise<Uint8Array> {
    const dir = await this.dir(path.slice(0, Math.max(0, path.lastIndexOf('/'))));
    const name = path.slice(path.lastIndexOf('/') + 1);
    const file = await (await dir.getFileHandle(name)).getFile();
    return new Uint8Array(await file.arrayBuffer());
  }

  async write(
    path: string,
    bytes: Uint8Array,
    opts?: { expectedMtimeMs?: number },
  ): Promise<{ mtimeMs: number; size: number }> {
    const dirPart = path.slice(0, Math.max(0, path.lastIndexOf('/')));
    const name = path.slice(path.lastIndexOf('/') + 1);
    const dir = await this.dir(dirPart, true);
    // 乐观并发：外部修改检测（文件被其他程序改过则拒绝，计划书 5.2）
    if (opts?.expectedMtimeMs !== undefined) {
      try {
        const existing = await (await dir.getFileHandle(name)).getFile();
        if (existing.lastModified !== opts.expectedMtimeMs) throw new ExternalChangeError(path);
      } catch (err) {
        if (err instanceof ExternalChangeError) throw err;
        // 文件不存在：视为可写
      }
    }
    const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await writable.write(bytes as BufferSource);
    await writable.close();
    const file = await (await dir.getFileHandle(name)).getFile();
    return { mtimeMs: file.lastModified, size: bytes.byteLength };
  }

  /** rename = 读-写-删（API 无原生 rename）。先写后删：中途失败不丢数据。 */
  async rename(from: string, to: string): Promise<void> {
    const bytes = await this.read(from);
    await this.write(to, bytes);
    await this.remove(from);
  }

  async remove(path: string, opts?: { recursive?: boolean }): Promise<void> {
    const dirPart = path.slice(0, Math.max(0, path.lastIndexOf('/')));
    const name = path.slice(path.lastIndexOf('/') + 1);
    const dir = await this.dir(dirPart);
    try {
      await dir.getDirectoryHandle(name);
      await dir.removeEntry(name, { recursive: opts?.recursive ?? false });
      return;
    } catch {
      // 不是目录：按文件删除
    }
    await dir.removeEntry(name);
  }
}

/** 应用私有元数据：OPFS（站点私有存储）下的 JSON KV。 */
export class OpfsMetadata implements MetadataStore {
  private cache = new Map<string, unknown>();
  private loaded = false;
  private readonly injectedRoot: Promise<FileSystemDirectoryHandle> | null;

  constructor(injectedRoot?: Promise<FileSystemDirectoryHandle>) {
    this.injectedRoot = injectedRoot ?? null;
  }

  private async fileHandle(): Promise<FileSystemFileHandle> {
    const root =
      this.injectedRoot ??
      navigator.storage.getDirectory().then((r) => r as FileSystemDirectoryHandle);
    const dir = (await (await root).getDirectoryHandle('.md-editor-meta', { create: true })) as DirectoryHandle;
    return dir.getFileHandle('meta.json', { create: true });
  }

  private async ensure(): Promise<void> {
    if (this.loaded) return;
    try {
      const file = await (await this.fileHandle()).getFile();
      const parsed = JSON.parse(await file.text()) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) this.cache.set(k, v);
    } catch {
      // 首次运行没有元数据文件
    }
    this.loaded = true;
  }

  private async flush(): Promise<void> {
    await this.ensure();
    const obj = Object.fromEntries(this.cache);
    const writable = await (await this.fileHandle()).createWritable();
    await writable.write(new TextEncoder().encode(JSON.stringify(obj)) as BufferSource);
    await writable.close();
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    await this.ensure();
    return this.cache.get(key) as T | undefined;
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.ensure();
    this.cache.set(key, value);
    await this.flush();
  }

  async delete(key: string): Promise<void> {
    await this.ensure();
    this.cache.delete(key);
    await this.flush();
  }

  async keys(prefix?: string): Promise<string[]> {
    await this.ensure();
    const all = [...this.cache.keys()];
    return prefix ? all.filter((k) => k.startsWith(prefix)) : all;
  }
}

// ---------- 目录句柄持久化（IndexedDB 可存储结构化可克隆的句柄） ----------

const PREFS_DB = 'md-editor-prefs';

interface PrefsDB extends DBSchema {
  handles: {
    key: string;
    value: FileSystemDirectoryHandle;
  };
}

export async function saveDirectoryHandle(handle: FileSystemDirectoryHandle): Promise<void> {
  const { openDB } = await import('idb');
  const db = await openDB<PrefsDB>(PREFS_DB, 1, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('handles')) db.createObjectStore('handles');
    },
  });
  await db.put('handles', handle, 'workspace');
  db.close();
}

export async function loadDirectoryHandle(): Promise<DirectoryHandle | null> {
  try {
    const { openDB } = await import('idb');
    const db = await openDB<PrefsDB>(PREFS_DB, 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('handles')) db.createObjectStore('handles');
      },
    });
    const handle = await db.get('handles', 'workspace');
    db.close();
    return (handle as DirectoryHandle) ?? null;
  } catch {
    return null;
  }
}

export async function clearDirectoryHandle(): Promise<void> {
  try {
    const { openDB } = await import('idb');
    const db = await openDB<PrefsDB>(PREFS_DB, 1);
    await db.delete('handles', 'workspace');
    db.close();
  } catch {
    // 忽略：清理失败不影响主流程
  }
}

export async function createFileSystemAccessWorkspace(
  root: DirectoryHandle,
): Promise<{ storage: FileSystemAccessStorage; metadata: MetadataStore }> {
  return { storage: new FileSystemAccessStorage(root), metadata: new OpfsMetadata() };
}
