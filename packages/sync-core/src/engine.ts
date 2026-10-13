import type { ChangePage, OpResult, SyncOperation } from './index.js';

/**
 * 工作区同步引擎（M4 应用侧，SYNC-02/03/05 的最小闭环）。
 *
 * 语义（计划书 6.3）：
 * - 推送在先、拉取在后；两端都改时**保留双方**：云端版本存为独立冲突副本
 *   （`<名> (云端-N).md`），本地版本保持原路径，由用户手动合并；
 * - 改名以「内容哈希不变的新路径」识别并走 rename 协议；删除走墓碑；
 * - 自己设备产生的变更在拉取时跳过（回声）；
 * - 游标持久化在文件源的元数据中，重启后增量续传。
 *
 * v0 边界（如实声明）：documentId 即工作区相对路径（身份与路径分离属 v1.0）；
 * 仅同步可按 UTF-8 解码的文本文件（二进制附件走附件通道属后续）。
 */

/** 与具体存储解耦的文件源（由应用层用 WorkspaceService 适配）。 */
export interface SyncFileSource {
  /** 当前全部文件（含字节） */
  listFiles(): Promise<Array<{ path: string; bytes: Uint8Array }>>;
  writeFile(path: string, bytes: Uint8Array): Promise<void>;
  removeFile(path: string): Promise<void>;
  /** 现存全部路径（冲突副本唯一命名用） */
  existingPaths(): Promise<Set<string>>;
  readMeta<T>(key: string): Promise<T | undefined>;
  writeMeta(key: string, value: unknown): Promise<void>;
}

/** 与 SyncHttpClient 结构兼容的传输接口（测试可用 InMemorySyncServer 适配）。 */
export interface SyncTransport {
  applyOperation(op: SyncOperation, meta?: { deviceId?: string }): Promise<OpResult>;
  listChanges(cursor?: string, limit?: number): Promise<ChangePage>;
}

export interface SyncEngineState {
  cursor: string;
  /** 路径 → 上次同步的内容哈希与服务器版本 */
  files: Record<string, { hash: string; revision: number }>;
}

export interface SyncReport {
  pushed: number;
  pulled: number;
  renamed: number;
  deleted: number;
  /** 双方修改冲突：云端版本已存为副本，本地版本保持原路径 */
  conflicts: Array<{ path: string; conflictPath: string }>;
  errors: string[];
}

const STATE_KEY = 'sync';
const MAX_PAGES = 50;

export function sha256HexOf(bytes: Uint8Array): Promise<string> {
  return crypto.subtle.digest('SHA-256', bytes as BufferSource).then((digest) =>
    Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(''),
  );
}

function opId(): string {
  const rand = crypto.getRandomValues(new Uint8Array(6));
  return `sync-${Date.now().toString(36)}-${Array.from(rand, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function tryDecodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null; // 非 UTF-8（二进制附件），v0 不走文本同步
  }
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** 在现有路径集合上生成不冲突的云端副本路径。 */
function uniqueConflictPath(existing: Set<string>, path: string): string {
  const lastSlash = path.lastIndexOf('/');
  const dot = path.lastIndexOf('.');
  const stem = dot > lastSlash ? path.slice(0, dot) : path;
  const ext = dot > lastSlash ? path.slice(dot) : '';
  for (let i = 1; ; i++) {
    const candidate = `${stem} (云端-${i})${ext}`;
    if (!existing.has(candidate)) return candidate;
  }
}

export class WorkspaceSyncEngine {
  constructor(
    private readonly source: SyncFileSource,
    private readonly transport: SyncTransport,
    private readonly deviceId: string,
    private readonly cloudLabel = '云端',
  ) {}

  private async loadState(): Promise<SyncEngineState> {
    const saved = await this.source.readMeta<SyncEngineState>(STATE_KEY);
    return saved && typeof saved.cursor === 'string' && saved.files
      ? { cursor: saved.cursor, files: saved.files }
      : { cursor: '0', files: {} };
  }

  /** 执行一次完整同步（推送 → 拉取）。返回报告；错误以字符串列出，不抛出。 */
  async syncNow(): Promise<SyncReport> {
    const report: SyncReport = { pushed: 0, pulled: 0, renamed: 0, deleted: 0, conflicts: [], errors: [] };
    const state = await this.loadState();
    const localFiles = await this.source.listFiles();
    const local = new Map<string, string>();
    for (const f of localFiles) local.set(f.path, await sha256HexOf(f.bytes));

    // ---------- 推送：改名 / 删除 ----------
    for (const [oldPath, prev] of Object.entries(state.files)) {
      if (local.has(oldPath)) continue;
      const renamedTo = [...local.entries()].find(([p, h]) => h === prev.hash && !state.files[p]);
      if (renamedTo) {
        const [newPath] = renamedTo;
        const result = await this.transport.applyOperation(
          {
            operationId: opId(), documentId: oldPath, baseRevision: prev.revision,
            type: 'rename', payload: { toPath: newPath }, clientTime: Date.now(),
          },
          { deviceId: this.deviceId },
        );
        if (result.status === 'applied' || result.status === 'duplicate') {
          state.files[newPath] = { hash: prev.hash, revision: result.revision ?? prev.revision };
          delete state.files[oldPath];
          report.renamed += 1;
        } else {
          report.errors.push(`改名未同步：${oldPath} → ${newPath}（${result.status}）`);
        }
      } else {
        const result = await this.transport.applyOperation(
          {
            operationId: opId(), documentId: oldPath, baseRevision: prev.revision,
            type: 'delete', payload: {}, clientTime: Date.now(),
          },
          { deviceId: this.deviceId },
        );
        if (result.status === 'applied' || result.status === 'duplicate') {
          delete state.files[oldPath];
          report.deleted += 1;
        } else {
          // 两端都改（本地删、云端改）：保留现状，拉取阶段会把云端内容带下来
          report.errors.push(`删除冲突：${oldPath} 云端有修改，已保留待手动处理`);
        }
      }
    }

    // ---------- 推送：新增 / 修改 ----------
    for (const [path, hashPromise] of local) {
      const hash = await hashPromise;
      const prev = state.files[path];
      if (prev && prev.hash === hash) continue;
      const bytes = localFiles.find((f) => f.path === path)!.bytes;
      const content = tryDecodeUtf8(bytes);
      if (content === null) {
        report.errors.push(`跳过非文本文件（附件通道属后续）：${path}`);
        continue;
      }
      const result = await this.transport.applyOperation(
        {
          operationId: opId(), documentId: path, baseRevision: prev?.revision ?? 0,
          type: 'upsert', payload: { content }, clientTime: Date.now(),
        },
        { deviceId: this.deviceId },
      );
      if (result.status === 'applied' || result.status === 'duplicate') {
        state.files[path] = { hash, revision: result.revision ?? prev?.revision ?? 0 };
        report.pushed += 1;
      } else if (result.status === 'conflict') {
        await this.keepCloudCopy(path, hash, result, state, report);
      } else {
        report.errors.push(`推送被拒绝：${path}（${result.reason ?? result.status}）`);
      }
    }

    // ---------- 拉取 ----------
    let cursor = state.cursor;
    for (let page = 0; page < MAX_PAGES; page++) {
      const batch = await this.transport.listChanges(cursor, 200);
      for (const change of batch.changes) {
        await this.applyRemoteChange(change, state, report);
      }
      cursor = batch.cursor;
      if (!batch.hasMore) break;
    }

    state.cursor = cursor;
    await this.saveState(state);
    return report;
  }

  private async applyRemoteChange(
    change: import('./index.js').ServerChange,
    state: SyncEngineState,
    report: SyncReport,
  ): Promise<void> {
    if (change.deviceId === this.deviceId) return; // 自己的回声
    const localFiles = await this.source.listFiles();
    const localBytes = localFiles.find((f) => f.path === change.documentId)?.bytes ?? null;
    const localHash = localBytes ? await sha256HexOf(localBytes) : null;
    const prev = state.files[change.documentId];

    if (change.deleted) {
      if (!localBytes) {
        delete state.files[change.documentId];
        report.deleted += 1;
      } else if (prev && localHash === prev.hash) {
        await this.source.removeFile(change.documentId);
        delete state.files[change.documentId];
        report.deleted += 1;
      } else {
        report.errors.push(`删除冲突：${change.documentId} 本地有修改，已保留`);
      }
      return;
    }

    if (change.type === 'rename') {
      const toPath = change.toPath ?? '';
      if (toPath && prev && localBytes && localHash === prev.hash) {
        await this.source.writeFile(toPath, localBytes);
        await this.source.removeFile(change.documentId);
        state.files[toPath] = prev;
        delete state.files[change.documentId];
        report.renamed += 1;
      } else {
        report.errors.push(`改名未应用：${change.documentId} → ${toPath}（本地有修改，已保留）`);
      }
      return;
    }

    // upsert（含 create）
    if (prev && change.revision <= prev.revision) return; // 已应用过
    const remoteBytes = change.content !== undefined ? encodeUtf8(change.content) : null;
    const remoteHash = remoteBytes ? await sha256HexOf(remoteBytes) : null;
    if (localBytes && remoteHash !== null && localHash === remoteHash) {
      // 内容一致：仅推进版本
      state.files[change.documentId] = { hash: localHash, revision: change.revision };
      return;
    }
    if (!localBytes || (prev && localHash === prev.hash)) {
      // 本地不存在或与上次同步一致 → 应用远端版本
      if (remoteBytes && remoteHash) {
        await this.source.writeFile(change.documentId, remoteBytes);
        state.files[change.documentId] = { hash: remoteHash, revision: change.revision };
        report.pulled += 1;
      }
      return;
    }
    // 双方修改 → 保留双方（SYNC-03）：云端版本入副本，本地保持原路径
    if (remoteBytes && remoteHash) {
      const conflictPath = uniqueConflictPath(new Set(localFiles.map((f) => f.path)), change.documentId);
      await this.source.writeFile(conflictPath, remoteBytes);
      state.files[conflictPath] = { hash: remoteHash, revision: change.revision };
      // 原路径推进服务器基线：用户合并后内容变化会以新基线成功推送
      if (localHash) state.files[change.documentId] = { hash: localHash, revision: change.revision };
      report.pulled += 1;
      report.conflicts.push({ path: change.documentId, conflictPath });
    }
  }

  /** 推送冲突：取回云端当前内容落为副本，本地保持原路径并推进服务器基线。 */
  private async keepCloudCopy(
    path: string,
    localHash: string,
    result: OpResult,
    state: SyncEngineState,
    report: SyncReport,
  ): Promise<void> {
    const serverRevision = result.serverRevision ?? 0;
    const serverContent = await this.fetchLatestContent(path);
    if (serverContent === null) {
      report.errors.push(`同步冲突：${path}（无法取回云端版本，本地保持未合并修改）`);
      return;
    }
    const localFiles = await this.source.listFiles();
    const conflictPath = uniqueConflictPath(new Set(localFiles.map((f) => f.path)), path);
    const serverBytes = encodeUtf8(serverContent);
    await this.source.writeFile(conflictPath, serverBytes);
    state.files[conflictPath] = { hash: await sha256HexOf(serverBytes), revision: serverRevision };
    state.files[path] = { hash: localHash, revision: serverRevision };
    report.conflicts.push({ path, conflictPath });
  }

  /** 扫描全部变更，取文档当前的服务器内容（删除返回 null）。 */
  private async fetchLatestContent(documentId: string): Promise<string | null> {
    let cursor = '0';
    let latest: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const batch = await this.transport.listChanges(cursor, 200);
      for (const change of batch.changes) {
        if (change.documentId !== documentId) continue;
        if (change.deleted) latest = null;
        else if (change.content !== undefined) latest = change.content;
      }
      cursor = batch.cursor;
      if (!batch.hasMore) break;
    }
    return latest;
  }

  private async saveState(state: SyncEngineState): Promise<void> {
    await this.source.writeMeta(STATE_KEY, state);
  }
}
