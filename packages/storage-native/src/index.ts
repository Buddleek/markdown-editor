import { appDataDir, join } from '@tauri-apps/api/path';
import * as dialog from '@tauri-apps/plugin-dialog';
import * as fs from '@tauri-apps/plugin-fs';
import {
  CredentialStore,
  ExternalChangeError,
  type MetadataStore,
  type StatInfo,
  type StorageEvent,
  type StorageProvider,
  type Unsubscribe,
  type WorkspaceBootstrap,
} from '@md/storage-contracts';

/**
 * Tauri 桌面适配（Windows/macOS/Linux）。
 *
 * 约束与已知事项（对应计划书 5.1/9.3，详见 ADR-0002）：
 * - 用户通过系统目录选择器显式授权工作区根目录；能力配置（capabilities）
 *   将 fs 权限限定在 $HOME/**，Rust 侧校验路径归属；
 * - 写入策略当前为 truncate-write。同目录临时文件 + 原子替换需按目标
 *   文件系统逐平台验证（Windows rename 语义不同），属 M2 故障注入范围；
 * - watch 使用 notify 递归监听，事件仅作为“重新检查”信号。
 */
export class TauriStorage implements StorageProvider {
  readonly kind = 'native' as const;
  readonly displayName: string;

  /** 递归遍历上限：防止误选巨型目录导致卡死（MVP 保护）。 */
  private static readonly MAX_ENTRIES = 5000;
  private static readonly SKIP_DIRS = new Set(['.git', 'node_modules', '.md-editor-cache']);

  /** 最近一次 list() 是否因条目超限被截断（P2-8）：截断列表参与同步会把
   *  未列出的文件误判为已删除，同步前必须检查。 */
  private lastListTruncated = false;

  constructor(private readonly root: string) {
    this.displayName = root;
  }

  /** 列表是否不完整（同步类操作应拒绝执行而非当作全量）。 */
  isListTruncated(): boolean {
    return this.lastListTruncated;
  }

  private abs(path: string): string {
    return path ? `${this.root}/${path}` : this.root;
  }

  async init(): Promise<void> {
    if (!(await fs.exists(this.root))) {
      throw new Error(`工作区目录不存在：${this.root}`);
    }
  }

  private async walk(dir: string, out: StatInfo[], budget: { left: number }): Promise<void> {
    const entries = await fs.readDir(this.abs(dir));
    for (const entry of entries) {
      if (budget.left <= 0) {
        this.lastListTruncated = true;
        return;
      }
      budget.left -= 1;
      const rel = dir ? `${dir}/${entry.name}` : (entry.name ?? '');
      if (entry.isDirectory) {
        out.push({ path: rel, kind: 'dir' });
        if (!TauriStorage.SKIP_DIRS.has(entry.name)) {
          await this.walk(rel, out, budget);
        }
      } else {
        let size: number | undefined;
        let mtimeMs: number | undefined;
        try {
          const meta = await fs.stat(this.abs(rel));
          size = meta.isFile ? meta.size : undefined;
          mtimeMs = meta.mtime?.getTime?.();
        } catch {
          size = undefined;
        }
        out.push({ path: rel, kind: 'file', size, mtimeMs });
      }
    }
  }

  async list(): Promise<StatInfo[]> {
    this.lastListTruncated = false;
    const out: StatInfo[] = [];
    await this.walk('', out, { left: TauriStorage.MAX_ENTRIES });
    return out;
  }

  /** 完整列举（P3 >5000 条目工作区，同步用）：无上限；UI 树仍走 list() 的截断保护。 */
  async listAll(): Promise<StatInfo[]> {
    this.lastListTruncated = false;
    const out: StatInfo[] = [];
    await this.walk('', out, { left: Number.POSITIVE_INFINITY });
    return out;
  }

  async read(path: string): Promise<Uint8Array> {
    return fs.readFile(this.abs(path));
  }

  /** CR04：stat → 读 → 复核 stat，读取窗口内外部写入则重读（最多 3 次）。 */
  async readWithStat(path: string): Promise<{ bytes: Uint8Array; mtimeMs: number; size: number }> {
    const target = this.abs(path);
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await fs.stat(target).catch(() => undefined);
      const bytes = await fs.readFile(target);
      const after = await fs.stat(target).catch(() => undefined);
      const beforeMs = before?.mtime?.getTime?.();
      const afterMs = after?.mtime?.getTime?.();
      if (beforeMs !== undefined && afterMs !== undefined && beforeMs === afterMs) {
        return { bytes, mtimeMs: afterMs, size: bytes.byteLength };
      }
    }
    // 外部持续写入：退回最后一次读取内容与当前 mtime（上层有外部修改检测兜底）
    const bytes = await fs.readFile(target);
    const stat = await fs.stat(target).catch(() => undefined);
    return { bytes, mtimeMs: stat?.mtime?.getTime?.() ?? Date.now(), size: bytes.byteLength };
  }

  async write(
    path: string,
    bytes: Uint8Array,
    opts?: { expectedMtimeMs?: number },
  ): Promise<{ mtimeMs: number; size: number }> {
    const target = this.abs(path);
    const dir = target.slice(0, target.lastIndexOf('/'));
    if (dir && !(await fs.exists(dir))) {
      await fs.mkdir(dir, { recursive: true });
    }
    // 乐观并发（契约 WriteOptions）：外部修改检测，防止覆盖其他程序的改动
    if (opts?.expectedMtimeMs !== undefined) {
      try {
        const existing = await fs.stat(target);
        if (existing.mtime?.getTime?.() !== opts.expectedMtimeMs) throw new ExternalChangeError(path);
      } catch (err) {
        if (err instanceof ExternalChangeError) throw err;
        // 文件不存在：视为可写
      }
    }
    await fs.writeFile(target, bytes);
    const meta = await fs.stat(target);
    return { mtimeMs: meta.mtime?.getTime?.() ?? Date.now(), size: bytes.byteLength };
  }

  async rename(from: string, to: string): Promise<void> {
    const target = this.abs(to);
    const dir = target.slice(0, target.lastIndexOf('/'));
    if (dir && !(await fs.exists(dir))) {
      await fs.mkdir(dir, { recursive: true });
    }
    await fs.rename(this.abs(from), target);
  }

  async remove(path: string, opts?: { recursive?: boolean }): Promise<void> {
    await fs.remove(this.abs(path), { recursive: opts?.recursive ?? false });
  }

  watch(onEvent: (events: StorageEvent[]) => void): Unsubscribe {
    const stop = fs.watch(
      this.root,
      (event) => {
        const payload = event.paths?.[0]?.replace(/\\/g, '/').slice(this.root.length + 1);
        if (!payload) return;
        // notify 的事件类型是 'any' | {create|modify|remove|access} 判别联合；
        // 只作为“重新检查”信号使用，粗分三类即可（计划书 5.2）
        const kind = event.type;
        const type: StorageEvent['type'] =
          typeof kind === 'object' && 'create' in kind
            ? 'created'
            : typeof kind === 'object' && 'remove' in kind
              ? 'removed'
              : 'modified';
        onEvent([{ type, path: payload }]);
      },
      { recursive: true },
    );
    return () => void Promise.resolve(stop).then((fn) => fn()).catch(() => undefined);
  }
}

/**
 * 应用私有元数据（历史/回收站/最近文档）：appDataDir/workspace-meta/<workspaceId>.json。
 * 与浏览器侧 OpfsMetadata 同源的两项约束：
 * - 按工作区身份（目录内 .md-editor/workspace-id）分文件——不同本地目录的
 *   历史与回收站互不可见，且切换目录不会把 A 的同步状态套到 B 上（会误删云端）；
 * - Uint8Array（回收站字节）以 base64 标记对象可逆编码，否则 JSON 化成数字键
 *   对象后无法写回文件。
 * 旧版全局 workspace-meta.json 属未发布的骨架期产物，不做迁移。
 */
export class TauriMetadata implements MetadataStore {
  private cache = new Map<string, unknown>();
  private loaded = false;
  /** 本次会话改过/删除的键（CR02）：写回时只覆盖这些键，其余保留磁盘最新值 */
  private dirty = new Map<string, unknown>();
  private removed = new Set<string>();
  private file = '';
  private readonly root: string;

  constructor(root: string) {
    this.root = root.replace(/\\/g, '/');
  }

  private async ensure(): Promise<void> {
    if (this.loaded) return;
    const workspaceId = await this.ensureWorkspaceId();
    const base = await join(await appDataDir(), 'workspace-meta');
    try {
      await fs.mkdir(base, { recursive: true });
    } catch {
      // 已存在
    }
    this.file = await join(base, `${workspaceId}.json`);
    try {
      const raw = await fs.readFile(this.file);
      const parsed = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) this.cache.set(k, reviveMetaValue(v));
    } catch {
      // 首次运行没有元数据文件
    }
    this.loaded = true;
  }

  /** 读取（或首次创建）目录的工作区身份（与 storage-browser 的 ensureWorkspaceId 同约定）。 */
  private async ensureWorkspaceId(): Promise<string> {
    const metaDir = `${this.root}/.md-editor`;
    if (!(await fs.exists(metaDir))) await fs.mkdir(metaDir, { recursive: true });
    const idFile = `${metaDir}/workspace-id`;
    try {
      const id = new TextDecoder().decode(await fs.readFile(idFile)).trim();
      if (id) return id;
    } catch {
      // 不存在：首次打开该目录
    }
    const id = crypto.randomUUID();
    await fs.writeFile(idFile, new TextEncoder().encode(id));
    return id;
  }

  /** CR02：写回前重读磁盘最新内容，只覆盖本实例改过的键（同 OpfsMetadata）。
   *  同实例的并发 flush 经链式串行化，避免旧快照覆盖新写入。 */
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
      const raw = await fs.readFile(this.file);
      const parsed = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
      Object.assign(merged, parsed);
    } catch {
      // 无文件或损坏：从空开始
    }
    for (const [k, v] of this.dirty) merged[k] = encodeMetaValue(v);
    for (const k of this.removed) delete merged[k];
    await fs.writeFile(this.file, new TextEncoder().encode(JSON.stringify(merged)));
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

/** 深遍历：Uint8Array → 可 JSON 化的标记对象（与 OpfsMetadata 同格式）。 */
function encodeMetaValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { [BYTES_TAG]: bytesToBase64(value) };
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
      return base64ToBytes(record[BYTES_TAG] as string);
    }
    const keys = Object.keys(record);
    if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) {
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

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(base64: string): Uint8Array {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export class WorkspaceCancelledError extends Error {
  constructor() {
    super('用户取消了工作区目录选择');
    this.name = 'WorkspaceCancelledError';
  }
}

/**
 * 桌面凭据存储（同步设备令牌、AI API 密钥等，计划书 7.2）：
 * appDataDir/sync-credentials.json 单文件，按 key 分条。独立于 WebView
 * 站点数据——清理浏览器数据不影响；文件随用户配置目录 ACL 保护。
 * 系统凭据库（keyring/stronghold）迁移时仅替换本实现内部。
 * 旧版单令牌格式（{token}）读取兼容：视为 secrets.token。
 */
export class TauriCredentialStore implements CredentialStore {
  readonly kind = 'native' as const;

  private async file(): Promise<string> {
    return join(await appDataDir(), 'sync-credentials.json');
  }

  private async readAll(): Promise<Record<string, string>> {
    try {
      const file = await this.file();
      if (!(await fs.exists(file))) return {};
      const parsed = JSON.parse(new TextDecoder().decode(await fs.readFile(file))) as {
        token?: string;
        secrets?: Record<string, string>;
      };
      const secrets = { ...(parsed.secrets ?? {}) };
      if (typeof parsed.token === 'string' && secrets.token === undefined) secrets.token = parsed.token;
      return secrets;
    } catch {
      return {};
    }
  }

  private async writeAll(secrets: Record<string, string>): Promise<void> {
    const file = await this.file();
    await fs.writeFile(file, new TextEncoder().encode(JSON.stringify({ secrets })));
  }

  async load(key: string): Promise<string | null> {
    const secrets = await this.readAll();
    return secrets[key] ?? null;
  }

  async save(key: string, value: string): Promise<void> {
    const secrets = await this.readAll();
    secrets[key] = value;
    await this.writeAll(secrets);
  }

  async remove(key: string): Promise<void> {
    const secrets = await this.readAll();
    if (secrets[key] === undefined) return;
    delete secrets[key];
    await this.writeAll(secrets);
  }
}

/** 打开系统目录选择器并创建工作区。用户取消时抛出 WorkspaceCancelledError。 */
export async function createNativeWorkspace(): Promise<WorkspaceBootstrap> {
  const selected = await dialog.open({ directory: true, multiple: false, title: '选择 Markdown 工作区目录' });
  if (typeof selected !== 'string' || selected === '') throw new WorkspaceCancelledError();
  return createNativeWorkspaceAt(selected);
}

export function createNativeWorkspaceAt(root: string): WorkspaceBootstrap {
  const normalized = root.replace(/\\/g, '/');
  const storage = new TauriStorage(normalized);
  return { storage, metadata: new TauriMetadata(normalized) };
}
