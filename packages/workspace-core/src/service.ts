import {
  ExternalChangeError,
  withStorageLock,
  type MetadataStore,
  type StatInfo,
  type StorageProvider,
  type WriteResult,
} from '@md/storage-contracts';
import { extForMediaType, sha256Hex } from './hash.js';
import { parser as markdownParser } from '@lezer/markdown';
import {
  InvalidPathError,
  WORKSPACE_META_FILE,
  isMarkdownPath,
  joinPath,
  normalizePath,
  relativeLink,
  resolveRelativeLink,
  uniquePath,
} from './paths.js';
import { decodeText, encodeText, type NewlineKind } from './text.js';
import { buildTree, type TreeNode } from './tree.js';

export { InvalidPathError } from './paths.js';
export { buildTree } from './tree.js';
export type { TreeNode } from './tree.js';
export { countWords, decodeText, encodeText } from './text.js';
export type { DecodedText, EncodeOptions, NewlineKind } from './text.js';
export { sha256Hex } from './hash.js';
export * from './paths.js';
export { importWorkspacePackage } from './import.js';
export type { ZipImportResult } from './import.js';

export interface FileInfo {
  path: string;
  size: number;
  mtimeMs: number;
  isMarkdown: boolean;
}

export interface OpenDocument {
  path: string;
  text: string;
  hadBom: boolean;
  encodingOk: boolean;
  newline: NewlineKind;
  mtimeMs: number;
  size: number;
}

export interface Revision {
  id: string;
  path: string;
  createdAt: number;
  source: 'auto' | 'manual' | 'pre-restore';
  text: string;
  contentHash: string;
}

export interface TrashEntry {
  id: string;
  path: string;
  bytes: Uint8Array;
  deletedAt: number;
}

export interface WorkspaceManifest {
  name: string;
  version: 1;
  createdAt: number;
}

const MAX_REVISIONS_PER_DOC = 30;
const AUTO_REVISION_MIN_INTERVAL_MS = 2 * 60 * 1000;
const MAX_TRASH_ENTRIES = 50;

const revKey = (path: string) => `rev:${path}`;
const fileLockKey = (path: string) => `workspace-file:${path.toLowerCase()}`;
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

function withFileLocks<T>(paths: string[], work: () => Promise<T>): Promise<T> {
  const keys = [...new Set(paths.map(fileLockKey))].sort();
  const lock = (i: number): Promise<T> => i === keys.length ? work() : withStorageLock(keys[i]!, () => lock(i + 1));
  return lock(0);
}

function reservePath(occupied: Set<string>, path: string): void {
  const segments = path.split('/');
  for (let i = 1; i <= segments.length; i++) occupied.add(segments.slice(0, i).join('/'));
}

function assertImportPath(path: string): void {
  if (!path || path.split('/')[0]!.toLowerCase() === '.md-editor') throw new InvalidPathError(path);
  // 与本地目录/原生适配器的忽略集合保持一致；清单不读取这些目录的内容，
  // 因而不能可靠分配不会覆盖原文件的名称。按大小写无关口径跨平台拒绝。
  const ignored = path.split('/').find((part) =>
    ['.git', 'node_modules', '.md-editor-cache'].includes(part.toLowerCase()) || part.toLowerCase().startsWith('.md-editor-write-'));
  if (ignored) throw new Error(`不能导入存储忽略的目录“${ignored}”：${path}`);
}

function assertNoFileParent(path: string, files: Set<string>): void {
  const segments = path.toLowerCase().split('/');
  for (let i = 1; i < segments.length; i++) {
    if (files.has(segments.slice(0, i).join('/'))) throw new Error(`父路径已被文件占用：${path}`);
  }
}

/** Markdown 相对链接（含图片）的保守改写：仅当链接解析后命中改名映射时替换。
 *  CR09：只对路径部分应用映射，?query 与 #fragment 按原样保留。 */
function rewriteMappedLinks(text: string, docPath: string, mapping: Map<string, string>): string {
  const newDocPath = mapping.get(docPath) ?? docPath;
  const replacements: Array<{ from: number; to: number; text: string }> = [];
  markdownParser.parse(text).iterate({ enter(node) {
    if (node.name !== 'URL' || !['Link', 'Image', 'LinkReference'].includes(node.node.parent?.name ?? '')) return;
    const raw = text.slice(node.from, node.to);
    const angled = raw.startsWith('<') && raw.endsWith('>');
    // Markdown destinations can escape punctuation; the parser supplies exact source ranges.
    const url = (angled ? raw.slice(1, -1) : raw).replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]^_`{|}~\\])/g, '$1');
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('#')) return;
    const suffixMatch = /[?#]/.exec(url);
    const pathPart = suffixMatch ? url.slice(0, suffixMatch.index) : url;
    const suffix = suffixMatch ? url.slice(suffixMatch.index) : '';
    if (pathPart === '') return; // 纯锚点/纯查询不属于文件路径
    try {
      const abs = resolveRelativeLink(docPath, pathPart);
      if (!abs || !mapping.has(abs)) return;
      const newAbs = mapping.get(abs)!;
      // 从文档的新位置出发生成相对引用；空格按链接语义转义，后缀原样带回
      const destination = relativeLink(newDocPath, newAbs).split('/').map((segment) =>
        encodeURIComponent(segment).replace(/'/g, '%27')).join('/') + suffix;
      replacements.push({ from: node.from, to: node.to, text: angled ? `<${destination}>` : destination });
    } catch {
      // Invalid or external paths stay untouched.
    }
  } });
  for (const replacement of replacements.reverse()) {
    text = text.slice(0, replacement.from) + replacement.text + text.slice(replacement.to);
  }
  return text;
}

/**
 * 工作区服务：在 StorageProvider 能力接口之上实现文档、附件、回收站、
 * 历史快照与最近文档。正文始终以 Markdown 原文为准（原文权威）。
 */
export class WorkspaceService {
  private _name: string;
  private createdAt: number;
  private initialized = false;

  constructor(
    public readonly storage: StorageProvider,
    public readonly metadata: MetadataStore,
    name = '我的工作区',
  ) {
    this._name = name;
    this.createdAt = Date.now();
  }

  get name(): string {
    return this._name;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.storage.init();
    try {
      const raw = await this.storage.read(WORKSPACE_META_FILE);
      const manifest = JSON.parse(new TextDecoder().decode(raw)) as Partial<WorkspaceManifest>;
      if (typeof manifest.name === 'string' && manifest.name) this._name = manifest.name;
      if (typeof manifest.createdAt === 'number') this.createdAt = manifest.createdAt;
    } catch {
      await this.storage.write(
        WORKSPACE_META_FILE,
        new TextEncoder().encode(
          JSON.stringify(
            { name: this._name, version: 1, createdAt: this.createdAt } satisfies WorkspaceManifest,
            null,
            2,
          ),
        ),
      );
    }
    this.initialized = true;
  }

  async setName(name: string): Promise<void> {
    this._name = name;
    const manifest: WorkspaceManifest = { name, version: 1, createdAt: this.createdAt };
    await this.storage.write(
      WORKSPACE_META_FILE,
      new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    );
  }

  /** 列出全部用户可见文件（排除 .md-editor）。可能有截断上限（UI 树保护）。 */
  async listFiles(): Promise<FileInfo[]> {
    return this.toFileInfos(await this.storage.list());
  }

  /**
   * 完整列举（P3 >5000 条目工作区，同步等全量场景专用）：存储支持 listAll
   * 时无上限；否则退回 list()（未截断即完整）。过滤与排序口径与 listFiles 一致。
   */
  async listAllFiles(): Promise<FileInfo[]> {
    return this.toFileInfos(await this.listAllStats());
  }

  private listAllStats(): Promise<StatInfo[]> {
    return this.storage.listAll ? this.storage.listAll() : this.storage.list();
  }

  private async toFileInfos(stats: StatInfo[]): Promise<FileInfo[]> {
    const out: FileInfo[] = [];
    for (const s of stats) {
      if (s.kind !== 'file') continue;
      if (s.path.startsWith('.md-editor/') || s.path.startsWith('.')) continue;
      out.push({
        path: s.path,
        size: s.size ?? 0,
        mtimeMs: s.mtimeMs ?? 0,
        isMarkdown: isMarkdownPath(s.path),
      });
    }
    out.sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN'));
    return out;
  }

  async tree(): Promise<TreeNode[]> {
    return buildTree((await this.listFiles()).map((f) => f.path));
  }

  /** 存在性判断按大小写不敏感口径（与 uniquePath 一致，防大小写变体覆盖）。 */
  async exists(path: string): Promise<boolean> {
    const normalized = normalizePath(path).toLowerCase();
    const stats = await this.listAllStats();
    return stats.some((s) => s.path.toLowerCase() === normalized || s.path.toLowerCase().startsWith(`${normalized}/`));
  }

  async readDocument(path: string): Promise<OpenDocument> {
    const normalized = normalizePath(path);
    // CR04：正文与 mtime 必须来自同一快照——分两步读取时，外部写入落在
    // 两步之间会产出「旧正文 + 新基线」组合，随后的保存会覆盖从未加载过的新稿
    const snap = this.storage.readWithStat
      ? await this.storage.readWithStat(normalized)
      : await this.readWithStatFallback(normalized);
    const decoded = decodeText(snap.bytes);
    return {
      path,
      text: decoded.text,
      hadBom: decoded.hadBom,
      encodingOk: decoded.encodingOk,
      newline: decoded.newline,
      mtimeMs: snap.mtimeMs,
      size: snap.bytes.byteLength,
    };
  }

  /** 无 readWithStat 的存储：读取前后核对版本，不一致重试（最多 3 次）。 */
  private async readWithStatFallback(path: string): Promise<{ bytes: Uint8Array; mtimeMs: number; size: number }> {
    const statOf = async (): Promise<number | undefined> => {
      const stats = await this.listAllStats();
      return stats.find((s) => s.path === path)?.mtimeMs;
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await statOf();
      const bytes = await this.storage.read(path);
      const after = await statOf();
      if (before !== undefined && after !== undefined && before === after) {
        return { bytes, mtimeMs: after, size: bytes.byteLength };
      }
    }
    // 重试耗尽仍不能拼接不同观察中的正文和版本，否则会绕过保存冲突保护。
    throw new ExternalChangeError(path);
  }

  async writeDocument(
    path: string,
    text: string,
    opts: { newline: NewlineKind; bom: boolean; expectedMtimeMs?: number },
  ): Promise<WriteResult> {
    const normalized = normalizePath(path);
    const bytes = encodeText(text, { newline: opts.newline, bom: opts.bom });
    return withStorageLock(fileLockKey(normalized), () => this.storage.write(normalized, bytes, {
      expectedMtimeMs: opts.expectedMtimeMs,
    }));
  }

  /** 拉取前再次核对同步读取的原字节，与编辑器保存共用文件锁。 */
  async writeFileIfUnchanged(path: string, bytes: Uint8Array, expected: Uint8Array | null, beforeCommit?: () => void): Promise<boolean> {
    const normalized = normalizePath(path);
    return withStorageLock(fileLockKey(normalized), async () => {
      if (expected === null) {
        if (await this.exists(normalized)) return false;
        beforeCommit?.();
        await this.storage.write(normalized, bytes);
        return true;
      }
      try {
        const current = this.storage.readWithStat
          ? await this.storage.readWithStat(normalized)
          : await this.readWithStatFallback(normalized);
        if (!sameBytes(current.bytes, expected)) return false;
        beforeCommit?.();
        await this.storage.write(normalized, bytes, { expectedMtimeMs: current.mtimeMs });
        return true;
      } catch (err) {
        if (err instanceof ExternalChangeError || !(await this.exists(normalized))) return false;
        throw err;
      }
    });
  }

  /** 同步删除/移动只作用于已读取的版本，并与编辑器保存串行执行。 */
  async removeFileIfUnchanged(path: string, expected: Uint8Array, beforeCommit?: () => void): Promise<boolean> {
    const normalized = normalizePath(path);
    return withFileLocks([normalized], async () => {
      try {
        if (!sameBytes(await this.storage.read(normalized), expected)) return false;
        beforeCommit?.();
        await this.storage.remove(normalized);
        return true;
      } catch (err) {
        if (err instanceof ExternalChangeError || !(await this.exists(normalized))) return false;
        throw err;
      }
    });
  }

  async moveFileIfUnchanged(from: string, to: string, expected: Uint8Array, beforeCommit?: () => void): Promise<boolean> {
    const src = normalizePath(from);
    const dst = normalizePath(to);
    return withFileLocks([src, dst], async () => {
      try {
        if (!sameBytes(await this.storage.read(src), expected)) return false;
        if (src === dst) return true;
        if (await this.exists(dst)) return false;
        beforeCommit?.();
        await this.storage.rename(src, dst);
        return true;
      } catch (err) {
        if (err instanceof ExternalChangeError || !(await this.exists(src))) return false;
        throw err;
      }
    });
  }

  async createDocument(path: string, text = ''): Promise<FileInfo> {
    const normalized = normalizePath(path);
    const result = await withStorageLock(fileLockKey(normalized), async () => {
      if (await this.exists(normalized)) throw new Error(`已存在同名文件或目录：${normalized}`);
      return this.storage.write(normalized, encodeText(text, { newline: 'lf', bom: false }));
    });
    return { path: normalized, size: result.size, mtimeMs: result.mtimeMs, isMarkdown: isMarkdownPath(normalized) };
  }

  /**
   * 重命名文件；若 from 是目录前缀则移动整个目录（读-写-删）。
   * 仅大小写差异的重命名（readme.md → Readme.md）经唯一临时名中转：
   * 大小写不敏感文件系统上直接写目标会原地覆盖源文件，随后的删除会把文件删没。
   * 精确大小写的查重不因 caseOnly 跳过——大小写敏感存储（IndexedDB/Linux）
   * 上 todo.md 与 TODO.md 可并存，跳过会让第二跳静默覆盖同名异体文件。
   */
  async renamePath(from: string, to: string): Promise<void> {
    const src = normalizePath(from);
    const dst = normalizePath(to);
    if (src === dst) return;
    if (dst.startsWith(`${src}/`)) throw new Error('不能把目录移动到其自身内部');
    const caseOnly = src.toLowerCase() === dst.toLowerCase();
    if (!caseOnly && (await this.exists(dst))) throw new Error(`目标已存在：${dst}`);

    const all = (await this.listAllStats()).filter((entry) => entry.kind === 'file');
    if (caseOnly && all.some((f) => f.path === dst || f.path.startsWith(`${dst}/`))) {
      throw new Error(`目标已存在：${dst}`);
    }
    const isDir = all.some((f) => f.path.startsWith(`${src}/`));
    const targets = isDir
      ? all.filter((f) => f.path === src || f.path.startsWith(`${src}/`)).map((f) => f.path)
      : [src];
    const finalOf = (p: string) => (p === src ? dst : `${dst}${p.slice(src.length)}`);

    const move = async (fromPath: string, toPath: string): Promise<void> => {
      const bytes = await this.storage.read(fromPath);
      await this.storage.write(toPath, bytes);
    };

    if (caseOnly) {
      // 逐文件两跳（源 → 唯一临时名 → 最终名）：单文件失败时把仍处于临时名的
      // 文件搬回原名，已到最终名的文件内容与位置都正确、保持不动。重试时
      // targets 依磁盘现状重算，可从部分完成状态收敛（与整批两跳不同，
      // 后者第二跳失败会让全部文件滞留临时名且无法重试）。
      const taken = new Set(all.map((f) => f.path));
      for (const p of targets) {
        const tmp = uniquePath(taken, `${finalOf(p)}.renaming-tmp`);
        taken.add(tmp);
        try {
          await move(p, tmp);
          await this.storage.remove(p);
          await move(tmp, finalOf(p));
          await this.storage.remove(tmp);
        } catch (err) {
          try {
            await move(tmp, p);
            await this.storage.remove(tmp);
          } catch {
            // 回滚尽力而为：抛出原始错误（磁盘可能留有 .renaming-tmp 残骸）
          }
          throw err;
        }
      }
    } else {
      for (const p of targets) await move(p, finalOf(p));
    }
    for (const p of [...targets].sort((a, b) => b.length - a.length)) {
      if (!caseOnly) await this.storage.remove(p);
      const revs = await this.metadata.get<Revision[]>(revKey(p));
      if (revs) {
        await this.metadata.delete(revKey(p));
        const np = finalOf(p);
        await this.metadata.set(revKey(np), revs.map((r) => ({ ...r, path: np })));
      }
    }
    await this.rewriteRecents((p) => (p === src ? dst : p.startsWith(`${src}/`) ? `${dst}${p.slice(src.length)}` : p));
  }

  /** 删除 → 移入回收站（可恢复，计划书 2.1“删除有回收/恢复入口”）。
   *  先持久化回收站条目、再删源文件：元数据写入失败（配额/权限）时源文件
   *  仍在，删除可重试——「先删后记」的顺序会让文件在失败时真正丢失。 */
  async deleteToTrash(path: string): Promise<TrashEntry> {
    const normalized = normalizePath(path);
    const bytes = await this.storage.read(normalized);
    const entry: TrashEntry = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      path: normalized,
      bytes,
      deletedAt: Date.now(),
    };
    await this.updateMetadata<TrashEntry[]>('trash', (trash = []) =>
      [entry, ...trash].slice(0, MAX_TRASH_ENTRIES));
    if (!(await this.removeFileIfUnchanged(normalized, bytes))) throw new ExternalChangeError(normalized);
    await this.rewriteRecents((p) => (p === normalized ? '' : p));
    return entry;
  }

  async listTrash(): Promise<TrashEntry[]> {
    return (await this.metadata.get<TrashEntry[]>('trash')) ?? [];
  }

  /** 从回收站恢复；目标路径被占用时自动追加 " (1)"。返回实际恢复路径。 */
  async restoreFromTrash(id: string): Promise<string> {
    const trash = [...(await this.listTrash())];
    const entry = trash.find((t) => t.id === id);
    if (!entry) throw new Error('回收站中找不到该条目');
    const existing = new Set<string>();
    for (const stat of await this.listAllStats()) reservePath(existing, stat.path);
    const target = uniquePath(existing, entry.path);
    if (!(await this.writeFileIfUnchanged(target, entry.bytes, null))) throw new ExternalChangeError(target);
    await this.updateMetadata<TrashEntry[]>('trash', (latest = []) => latest.filter((t) => t.id !== id));
    return target;
  }

  async purgeTrash(): Promise<void> {
    await this.metadata.set('trash', []);
  }

  // ---------- 历史快照 ----------

  async listRevisions(path: string): Promise<Revision[]> {
    return (await this.metadata.get<Revision[]>(revKey(normalizePath(path)))) ?? [];
  }

  async addRevision(path: string, text: string, source: Revision['source']): Promise<Revision> {
    const normalized = normalizePath(path);
    const revision: Revision = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      path: normalized,
      createdAt: Date.now(),
      source,
      text,
      contentHash: await sha256Hex(text),
    };
    await this.updateMetadata<Revision[]>(revKey(normalized), (revs = []) =>
      [revision, ...revs].slice(0, MAX_REVISIONS_PER_DOC));
    return revision;
  }

  /** 自动快照：内容有变化且距上次快照超过间隔时记录。返回是否已记录。 */
  async maybeAutoRevision(path: string, text: string): Promise<boolean> {
    const revs = await this.listRevisions(path);
    const hash = await sha256Hex(text);
    if (revs[0]?.contentHash === hash) return false;
    if (revs[0] && Date.now() - revs[0].createdAt < AUTO_REVISION_MIN_INTERVAL_MS) return false;
    await this.addRevision(path, text, 'auto');
    return true;
  }

  /** 恢复历史：先把当前正文存为 pre-restore 快照，再写入历史文本。 */
  async restoreRevision(path: string, revisionId: string): Promise<void> {
    const revs = await this.listRevisions(path);
    const target = revs.find((r) => r.id === revisionId);
    if (!target) throw new Error('找不到该历史快照');
    const normalized = normalizePath(path);
    const snapshot = this.storage.readWithStat
      ? await this.storage.readWithStat(normalized)
      : await this.readWithStatFallback(normalized);
    const current = decodeText(snapshot.bytes);
    if (!current.encodingOk) throw new Error('当前文件不是有效的 UTF-8，无法安全备份并恢复历史');
    await this.addRevision(path, current.text, 'pre-restore');
    const bytes = encodeText(target.text, {
      newline: current.newline,
      bom: current.hadBom,
    });
    if (!(await this.writeFileIfUnchanged(normalized, bytes, snapshot.bytes))) throw new ExternalChangeError(normalized);
  }

  // ---------- 附件 ----------

  /** 按内容哈希落盘到 assets/，返回相对引用路径（去重）。 */
  async putAsset(bytes: Uint8Array, mediaType: string): Promise<string> {
    const hash = await sha256Hex(bytes);
    const path = `assets/${hash}.${extForMediaType(mediaType)}`;
    if (!(await this.exists(path))) {
      await this.storage.write(path, bytes);
    }
    return path;
  }

  readAsset = (path: string): Promise<Uint8Array> => this.storage.read(normalizePath(path));

  // ---------- 最近文档 ----------

  async getRecent(): Promise<string[]> {
    return (await this.metadata.get<string[]>('recent')) ?? [];
  }

  async pushRecent(path: string): Promise<void> {
    await this.updateMetadata<string[]>('recent', (current = []) =>
      [path, ...current.filter((p) => p !== path)].slice(0, 12));
  }

  /** 重命名/删除时同步修正最近列表与回收站路径引用。 */
  private async rewriteRecents(map: (p: string) => string): Promise<void> {
    await this.updateMetadata<string[]>('recent', (current = []) => {
      const next: string[] = [];
      for (const p of current) {
        const mapped = map(p);
        if (mapped && !next.includes(mapped)) next.push(mapped);
      }
      return next.slice(0, 12);
    });
  }

  private async updateMetadata<T>(key: string, mutate: (current: T | undefined) => T): Promise<void> {
    if (this.metadata.update) return this.metadata.update(key, mutate);
    await this.metadata.set(key, mutate(await this.metadata.get<T>(key)));
  }

  // ---------- 批量 ----------

  /**
   * 批量导入（拖拽/选择器），冲突时自动改名。返回实际写入路径。
   * 文件名中的目录分隔符会被剥离（扁平导入）。
   */
  async importFiles(
    files: Array<{ name: string; bytes: Uint8Array }>,
    targetDir = '',
  ): Promise<string[]> {
    const entries = files.map((f) => ({
      // 剥离来源路径，仅取文件名（用户本地文件的完整路径不可信）
      path: f.name.split(/[\\/]/).pop() ?? '未命名',
      bytes: f.bytes,
    }));
    const stats = await this.listAllStats();
    const existing = new Set<string>();
    for (const stat of stats) reservePath(existing, stat.path);
    const occupiedFiles = new Set(stats.filter((s) => s.kind === 'file').map((s) => s.path.toLowerCase()));
    const planned = entries.map((entry) => {
      const desired = normalizePath(targetDir ? joinPath(targetDir, entry.path) : entry.path);
      assertImportPath(desired);
      assertNoFileParent(desired, occupiedFiles);
      const target = uniquePath(existing, desired);
      reservePath(existing, target);
      occupiedFiles.add(target.toLowerCase());
      return { ...entry, target };
    });
    const written: string[] = [];
    for (const entry of planned) {
      if (!(await this.writeFileIfUnchanged(entry.target, entry.bytes, null))) throw new ExternalChangeError(entry.target);
      written.push(entry.target);
    }
    return written;
  }

  /**
   * 按相对路径批量导入（工作区包恢复，R10 两阶段）：
   * 1. 先为全部条目分配目标路径（冲突自动改名），建立 原路径→新路径 映射；
   * 2. 再写入；Markdown 文档内的相对链接若指向被改名的包内文件，按映射改写
   *    为自新位置出发的相对引用——包内引用关系保持，不指向工作区现有无关文档；
   * 非法路径（穿越/绝对路径）抛出 InvalidPathError。
   */
  async importEntries(entries: Array<{ path: string; bytes: Uint8Array }>): Promise<string[]> {
    const stats = await this.listAllStats();
    const existing = new Set<string>();
    for (const stat of stats) reservePath(existing, stat.path);
    const occupiedFiles = new Set(stats.filter((s) => s.kind === 'file').map((s) => s.path.toLowerCase()));
    const sources = new Set<string>();
    for (const entry of entries) {
      const source = normalizePath(entry.path);
      assertImportPath(source);
      if (sources.has(source.toLowerCase())) throw new Error(`重复的导入路径：${source}`);
      sources.add(source.toLowerCase());
    }
    for (const source of sources) assertNoFileParent(source, sources);
    const mapping = new Map<string, string>();
    for (const entry of entries) {
      const source = normalizePath(entry.path);
      // 底层防线（CR08）：即使调用方过滤遗漏，也绝不写入应用私有目录
      assertNoFileParent(source, occupiedFiles);
      const target = uniquePath(existing, source);
      mapping.set(source, target);
      reservePath(existing, target);
      occupiedFiles.add(target.toLowerCase());
    }
    const written: string[] = [];
    for (const entry of entries) {
      const source = normalizePath(entry.path);
      const target = mapping.get(source)!;
      let bytes = entry.bytes;
      if (isMarkdownPath(source)) {
        const decoded = decodeText(bytes);
        if (decoded.encodingOk) {
          const updated = rewriteMappedLinks(decoded.text, source, mapping);
          if (updated !== decoded.text) {
            // 按原文的 BOM/换行风格回写；非 UTF-8 条目跳过改写（有损重编码会损毁内容）
            bytes = encodeText(updated, { bom: decoded.hadBom, newline: decoded.newline });
          }
        }
      }
      if (!(await this.writeFileIfUnchanged(target, bytes, null))) throw new ExternalChangeError(target);
      written.push(target);
    }
    return written;
  }

  /** 全量读取（导出工作区包用），包含 .md-editor 清单但不包含应用私有元数据。 */
  async readAllFiles(): Promise<Map<string, Uint8Array>> {
    const stats = await this.listAllStats();
    const out = new Map<string, Uint8Array>();
    for (const s of stats) {
      if (s.kind !== 'file') continue;
      out.set(s.path, await this.storage.read(s.path));
    }
    return out;
  }

  assertNoExternalChange(path: string, err: unknown): never {
    if (err instanceof ExternalChangeError) throw err;
    throw err;
  }
}
