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

  /** 最近一次 list() 是否因条目超限被截断（P2-8）。截断的列表用于同步
   *  会把「未列出的文件」误判为已删除并推送墓碑——同步前必须检查。 */
  private lastListTruncated = false;

  constructor(private readonly root: DirectoryHandle) {
    this.displayName = `本地目录：${root.name}`;
  }

  /** 列表是否不完整（同步类操作应拒绝执行而非当作全量）。 */
  isListTruncated(): boolean {
    return this.lastListTruncated;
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
      if (budget.left <= 0) {
        this.lastListTruncated = true;
        return;
      }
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
    this.lastListTruncated = false;
    const out: StatInfo[] = [];
    await this.walk(this.root, '', out, { left: FileSystemAccessStorage.MAX_ENTRIES });
    return out;
  }

  /** 完整列举（P3 >5000 条目工作区，同步用）：无上限；UI 树仍走 list() 的截断保护。 */
  async listAll(): Promise<StatInfo[]> {
    this.lastListTruncated = false;
    const out: StatInfo[] = [];
    await this.walk(this.root, '', out, { left: Number.POSITIVE_INFINITY });
    return out;
  }

  async read(path: string): Promise<Uint8Array> {
    const dir = await this.dir(path.slice(0, Math.max(0, path.lastIndexOf('/'))));
    const name = path.slice(path.lastIndexOf('/') + 1);
    const file = await (await dir.getFileHandle(name)).getFile();
    return new Uint8Array(await file.arrayBuffer());
  }

  /** CR04：File 对象是一次内容 + mtime 的同一快照。 */
  async readWithStat(path: string): Promise<{ bytes: Uint8Array; mtimeMs: number; size: number }> {
    const dir = await this.dir(path.slice(0, Math.max(0, path.lastIndexOf('/'))));
    const name = path.slice(path.lastIndexOf('/') + 1);
    const file = await (await dir.getFileHandle(name)).getFile();
    return { bytes: new Uint8Array(await file.arrayBuffer()), mtimeMs: file.lastModified, size: file.size };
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

/** 应用私有元数据：OPFS（站点私有存储）下的 JSON KV。
 *  R07：按工作区身份隔离（.md-editor-meta/<workspaceId>/），不同本地目录
 *  的历史/回收站/最近文档互不可见；
 *  R08：二进制值（回收站 bytes）以 base64 可逆编码存储，旧格式（JSON 化的
 *  数字键对象）在读取时尽力还原，避免升级后无法恢复。 */
export class OpfsMetadata implements MetadataStore {
  private cache = new Map<string, unknown>();
  private loaded = false;
  /** 本次会话改过的键（CR02）：写回时只覆盖这些键，其余保留磁盘最新值 */
  private dirty = new Map<string, unknown>();
  /** 本次会话删除过的键 */
  private removed = new Set<string>();
  private readonly opfsRoot: Promise<FileSystemDirectoryHandle> | null;
  private readonly workspaceId: string;

  constructor(workspaceId: string, injectedRoot?: Promise<FileSystemDirectoryHandle>) {
    this.workspaceId = workspaceId;
    this.opfsRoot = injectedRoot ?? null;
  }

  private async dirHandle(): Promise<DirectoryHandle> {
    const root = this.opfsRoot ?? navigator.storage.getDirectory().then((r) => r as FileSystemDirectoryHandle);
    const base = (await (await root).getDirectoryHandle('.md-editor-meta', { create: true })) as DirectoryHandle;
    return base.getDirectoryHandle(this.workspaceId, { create: true }) as Promise<DirectoryHandle>;
  }

  private async fileHandle(): Promise<FileSystemFileHandle> {
    return (await this.dirHandle()).getFileHandle('meta.json', { create: true });
  }

  private async ensure(): Promise<void> {
    if (this.loaded) return;
    try {
      const file = await (await this.fileHandle()).getFile();
      const parsed = JSON.parse(await file.text()) as unknown;
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          this.cache.set(k, reviveMetaValue(v));
        }
      }
    } catch {
      // 首次运行没有元数据文件
    }
    this.loaded = true;
  }

  /**
   * CR02：写回前重读磁盘最新内容，只覆盖本实例改过的键。
   * 同一工作区的另一个实例（另一标签页/进程）在本次会话期间的写入
   * 不会被本实例的旧缓存整体抹掉。残余的并发窗口由键级 LWW 承担。
   * 同实例的并发 flush（上层多处 fire-and-forget 调用 set）经链式串行化，
   * 否则后完成者会用旧快照覆盖先完成者刚写入的键。
   */
  private flushChain: Promise<void> = Promise.resolve();

  private async flush(): Promise<void> {
    await this.ensure();
    const run = this.flushChain.catch(() => undefined).then(() => this.doFlush());
    this.flushChain = run;
    await run;
  }

  private async doFlush(): Promise<void> {
    const merged: Record<string, unknown> = {};
    try {
      const file = await (await this.fileHandle()).getFile();
      const parsed = JSON.parse(await file.text()) as unknown;
      if (parsed && typeof parsed === 'object') Object.assign(merged, parsed as Record<string, unknown>);
    } catch {
      // 无文件或损坏：从空开始
    }
    for (const [k, v] of this.dirty) merged[k] = encodeMetaValue(v);
    for (const k of this.removed) delete merged[k];
    const writable = await (await this.fileHandle()).createWritable();
    await writable.write(new TextEncoder().encode(JSON.stringify(merged)) as BufferSource);
    await writable.close();
    this.dirty.clear();
    this.removed.clear();
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    await this.ensure();
    return this.cache.get(key) as T | undefined;
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.ensure();
    this.cache.set(key, value);
    this.dirty.set(key, value);
    this.removed.delete(key);
    await this.flush();
  }

  async delete(key: string): Promise<void> {
    await this.ensure();
    this.cache.delete(key);
    this.dirty.delete(key);
    this.removed.add(key);
    await this.flush();
  }

  async keys(prefix?: string): Promise<string[]> {
    await this.ensure();
    const all = [...this.cache.keys()];
    return prefix ? all.filter((k) => k.startsWith(prefix)) : all;
  }
}

const BYTES_TAG = '__bytes_b64';

/** 深遍历：Uint8Array → 可 JSON 化的标记对象。 */
function encodeMetaValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { [BYTES_TAG]: arrayBufferToBase64(value) };
  }
  if (Array.isArray(value)) return value.map(encodeMetaValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = encodeMetaValue(v);
    return out;
  }
  return value;
}

/** 深遍历：标记对象 → Uint8Array；兼容旧格式（JSON 化的数字键字节对象）。 */
function reviveMetaValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reviveMetaValue);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record[BYTES_TAG] === 'string') {
      return base64ToUint8Array(record[BYTES_TAG] as string);
    }
    const keys = Object.keys(record);
    if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) {
      // 旧格式：JSON.stringify(Uint8Array) 产生的数字键对象
      const bytes = new Uint8Array(keys.length);
      for (const k of keys) bytes[Number(k)] = Number(record[k]);
      return bytes;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) out[k] = reviveMetaValue(v);
    return out;
  }
  return value;
}

function arrayBufferToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * 读取（或首次创建）目录的工作区身份（R07）。
 * 身份存放在目录内 `.md-editor/workspace-id`——随目录走、与位置无关，
 * 同名不同位置的目录天然隔离；首次打开时生成并写入。
 */
export async function ensureWorkspaceId(root: DirectoryHandle): Promise<string> {
  const metaDir = (await root.getDirectoryHandle('.md-editor', { create: true })) as DirectoryHandle;
  try {
    const file = await (await metaDir.getFileHandle('workspace-id')).getFile();
    const id = (await file.text()).trim();
    if (id) return id;
  } catch {
    // 不存在：首次打开该目录
  }
  const id = crypto.randomUUID();
  const writable = await (await metaDir.getFileHandle('workspace-id', { create: true })).createWritable();
  await writable.write(new TextEncoder().encode(id) as BufferSource);
  await writable.close();
  return id;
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
  // R07：以目录内持久化的工作区身份隔离 OPFS 元数据
  const workspaceId = await ensureWorkspaceId(root);
  return { storage: new FileSystemAccessStorage(root), metadata: new OpfsMetadata(workspaceId) };
}
