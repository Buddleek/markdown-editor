import { isSafeSyncPath } from './paths.js';
export { isSafeSyncPath } from './paths.js';

/**
 * 基础同步协议（计划书 6.2 / 6.3）。第一版约束：
 * - 单人多设备；不做实时光标与多人协同；
 * - 每个 op 携带 operationId 与 baseRevision；服务器在事务内核对基线版本，
 *   不接受“最后时间戳覆盖”；
 * - 同一 operationId 重试必须返回同一结果（幂等）；
 * - 删除以墓碑记录，避免“复活”；冲突时保留双方内容。
 */

export type OpType = 'upsert' | 'delete' | 'rename';

export interface SyncOperation {
  operationId: string;
  documentId: string;
  /** 客户端所基于的服务器版本；0 表示新建 */
  baseRevision: number;
  type: OpType;
  /** upsert: { content } 或 { attachmentHash }（二选一），path 为当前工作区路径；
   *  rename: { toPath }。旧客户端更新原路径未变的文档时可省略 path。 */
  payload: { content?: string; toPath?: string; attachmentHash?: string; path?: string };
  /** 客户端时间仅用于排序展示，绝不用于版本判定 */
  clientTime: number;
}

export type OpStatus = 'applied' | 'duplicate' | 'conflict' | 'rejected';

/** contents 中标记附件引用文档的前缀（content() 返回该串，字节经附件通道取）。 */
export const ATTACHMENT_REF_PREFIX = '__attachment__:';

/** 判断 content() 返回值是否为附件引用（是则返回哈希）。 */
export function parseAttachmentRef(content: string): string | null {
  return content.startsWith(ATTACHMENT_REF_PREFIX) ? content.slice(ATTACHMENT_REF_PREFIX.length) : null;
}

export interface OpResult {
  operationId: string;
  status: OpStatus;
  /** 服务端确认的稳定身份；旧服务端可能不返回。 */
  documentId?: string;
  /** applied/duplicate 时的新版本号 */
  revision?: number;
  /** conflict 时的服务器当前版本 */
  serverRevision?: number;
  reason?: string;
}

/** InMemorySyncServer 的完整状态快照（服务端持久化用）。 */
export interface SyncServerSnapshot {
  revisions: Array<[string, number]>;
  contents: Array<[string, string]>;
  paths: Array<[string, string]>;
  tombstones: string[];
  log: ServerChange[];
  seen: Array<[string, OpResult]>;
  /** 已压缩掉的日志前缀条数（游标是虚拟下标；缺省 0 兼容旧快照） */
  logOffset?: number;
}

export interface ServerChange {
  documentId: string;
  /** 当前文件路径。快照及改名后的 upsert 不能只携带初始 documentId。 */
  path?: string;
  revision: number;
  operationId: string | null;
  type: OpType | 'create';
  content?: string;
  /** upsert 引用已上传附件（二进制文档，SYNC-04）：字节经附件通道下载 */
  attachmentHash?: string;
  toPath?: string;
  /** delete 墓碑 */
  deleted: boolean;
  /** 提交该变更的设备（由认证层归因，可选） */
  deviceId?: string;
}

export interface ChangePage {
  /** 服务器游标：客户端必须原样回传，不得自行构造 */
  cursor: string;
  changes: ServerChange[];
  hasMore: boolean;
}

/** 同步状态机（计划书 6.3）：仅本地 / 待同步 / 同步中 / 已同步 / 冲突 / 失败。 */
export type SyncState = 'local-only' | 'pending' | 'syncing' | 'synced' | 'conflict' | 'failed';

/** 文档是否需要在客户端保留冲突副本：编辑冲突与删除-修改竞态都必须保留双方。 */
export function requiresConflictCopy(result: OpResult): boolean {
  return result.status === 'conflict';
}

/**
 * 内存参考服务器：定义第一版语义的最小权威实现。
 * 真实服务端（Fastify + PostgreSQL，见 apps/sync-server/README.md）必须满足
 * 相同的事务语义，并补充认证、资源归属校验、限流与审计字段。
 */
export class InMemorySyncServer {
  private revisions = new Map<string, number>();
  private contents = new Map<string, string>();
  private paths = new Map<string, string>(); // documentId -> path
  private tombstones = new Set<string>();
  private log: ServerChange[] = [];
  private seen = new Map<string, OpResult>(); // operationId -> 首次结果（幂等）
  /** 已压缩掉的日志前缀条数：游标是虚拟下标，内部下标 = 虚拟 - logOffset */
  private logOffset = 0;

  /** 版本号按文档递增：baseRevision 是文档级基线，不是全局日志序号。 */
  private bumpRevision(documentId: string): number {
    const next = (this.revisions.get(documentId) ?? 0) + 1;
    this.revisions.set(documentId, next);
    return next;
  }

  applyOperation(op: SyncOperation, meta?: { deviceId?: string; hasAttachment?: (hash: string) => boolean }): OpResult {
    if (!op.operationId || !isSafeSyncPath(op.documentId) ||
        !Number.isSafeInteger(op.baseRevision) || op.baseRevision < 0 ||
        !['upsert', 'rename', 'delete'].includes(op.type) ||
        !op.payload || typeof op.payload !== 'object' ||
        (op.type === 'rename' && !isSafeSyncPath(op.payload.toPath)) ||
        (op.type === 'upsert' && op.payload.path !== undefined && !isSafeSyncPath(op.payload.path))) {
      return { operationId: op.operationId, status: 'rejected', reason: '无效的同步操作或工作区相对路径' };
    }
    const prior = this.seen.get(op.operationId);
    if (prior) return { ...prior, status: prior.status === 'applied' ? 'duplicate' : prior.status };

    const requestedPath = op.type === 'upsert' ? op.payload.path : undefined;
    const creatingAtPath = requestedPath !== undefined && op.baseRevision === 0;
    if (creatingAtPath) {
      op = { ...op, documentId: this.documentIdForCreate(requestedPath) };
    }
    const current = this.revisions.get(op.documentId) ?? 0;
    const currentPath = this.currentPathOf(op.documentId);
    if (op.type === 'upsert' && requestedPath === undefined && currentPath !== op.documentId) {
      // 旧客户端可能已给重建文件误记非零基线。缺少路径时无法确认它编辑的是哪一份文档。
      const result: OpResult = {
        operationId: op.operationId,
        status: 'rejected',
        reason: `更新已改名文档需要提供当前路径，请升级客户端：${currentPath}`,
      };
      this.seen.set(op.operationId, result);
      return result;
    }
    if (op.baseRevision !== current || (current > 0 && requestedPath !== undefined && requestedPath !== currentPath)) {
      const result: OpResult = {
        operationId: op.operationId,
        status: 'conflict',
        documentId: op.documentId,
        serverRevision: current,
        reason: requestedPath !== undefined && requestedPath !== currentPath
          ? `文档已移动：${requestedPath} → ${currentPath}`
          : `基线版本不匹配：客户端基于 ${op.baseRevision}，服务器为 ${current}`,
      };
      this.seen.set(op.operationId, result);
      return result;
    }

    if (op.type === 'delete') {
      this.bumpRevision(op.documentId);
      this.contents.delete(op.documentId);
      this.tombstones.add(op.documentId);
      return this.commit(op, { deleted: true }, meta?.deviceId);
    }

    if (op.type === 'rename') {
      if (!this.contents.has(op.documentId) || this.tombstones.has(op.documentId)) {
        const rejected: OpResult = { operationId: op.operationId, status: 'rejected', reason: '不能改名不存在或已删除的文档' };
        this.seen.set(op.operationId, rejected);
        return rejected;
      }
      if (!op.payload.toPath) {
        const rejected: OpResult = { operationId: op.operationId, status: 'rejected', reason: '缺少 toPath' };
        this.seen.set(op.operationId, rejected);
        return rejected;
      }
      // 目标路径已被其他文档占用时拒绝：放行会让两台设备在拉取时互相覆盖
      const target = op.payload.toPath;
      const occupied = [...this.revisions.keys()].some(
        (doc) => doc !== op.documentId && !this.tombstones.has(doc) && this.currentPathOf(doc) === target,
      );
      if (occupied) {
        const rejected: OpResult = {
          operationId: op.operationId,
          status: 'rejected',
          reason: `目标路径已被占用：${target}`,
        };
        this.seen.set(op.operationId, rejected);
        return rejected;
      }
      this.paths.set(op.documentId, op.payload.toPath);
      this.bumpRevision(op.documentId);
      return this.commit(op, { toPath: op.payload.toPath }, meta?.deviceId);
    }

    // upsert（文本 content 或附件引用二选一）
    const hasContent = typeof op.payload.content === 'string';
    const hasAttachment = typeof op.payload.attachmentHash === 'string';
    if (hasContent === hasAttachment) {
      const rejected: OpResult = {
        operationId: op.operationId,
        status: 'rejected',
        reason: hasContent ? 'content 与 attachmentHash 只能二选一' : '缺少 content 或 attachmentHash',
      };
      this.seen.set(op.operationId, rejected);
      return rejected;
    }
    if (hasAttachment && !/^[0-9a-f]{64}$/.test(op.payload.attachmentHash!)) {
      const rejected: OpResult = { operationId: op.operationId, status: 'rejected', reason: '附件哈希必须是 64 位十六进制字符串' };
      this.seen.set(op.operationId, rejected);
      return rejected;
    }
    if (hasAttachment && meta?.hasAttachment && !meta.hasAttachment(op.payload.attachmentHash!)) {
      // 临时上传/GC 竞态不记入幂等结果，重新上传后同一操作可以重试。
      return { operationId: op.operationId, status: 'rejected', reason: '附件尚未上传或已被回收，请重新上传' };
    }
    // 用当前路径查重。改名后 documentId 对应的原路径可由另一文档使用。
    const targetPath = requestedPath ?? currentPath;
    const upsertOccupied = !creatingAtPath && [...this.revisions.keys()].some(
      (doc) => doc !== op.documentId && !this.tombstones.has(doc) && this.currentPathOf(doc) === targetPath,
    );
    if (upsertOccupied) {
      const rejected: OpResult = {
        operationId: op.operationId,
        status: 'rejected',
        reason: `目标路径已被占用：${targetPath}`,
      };
      this.seen.set(op.operationId, rejected);
      return rejected;
    }
    if (targetPath !== currentPath) this.paths.set(op.documentId, targetPath);
    this.tombstones.delete(op.documentId);
    if (hasAttachment) {
      // 二进制文档：服务器不存内容，仅登记附件引用（字节在附件存储中按哈希寻址）
      const hash = op.payload.attachmentHash!;
      this.contents.set(op.documentId, `${ATTACHMENT_REF_PREFIX}${hash}`);
      this.bumpRevision(op.documentId);
      return this.commit(op, { attachmentHash: hash }, meta?.deviceId);
    }
    this.contents.set(op.documentId, op.payload.content!);
    this.bumpRevision(op.documentId);
    return this.commit(op, { content: op.payload.content! }, meta?.deviceId);
  }

  /** 先按路径查找同名文档（含墓碑），延续首次推送冲突和重建语义。 */
  private documentIdForCreate(path: string): string {
    let tombstone: string | undefined;
    for (const documentId of this.revisions.keys()) {
      if (this.currentPathOf(documentId) !== path) continue;
      if (!this.tombstones.has(documentId)) return documentId;
      tombstone ??= documentId;
    }
    if (tombstone !== undefined) return tombstone;
    let documentId = path;
    while (this.revisions.has(documentId)) documentId = `sync-doc-${crypto.randomUUID()}`;
    return documentId;
  }

  /** 文档当前对外路径。改名或重用旧路径后，路径与身份分开存储。 */
  private currentPathOf(documentId: string): string {
    return this.paths.get(documentId) ?? documentId;
  }

  private commit(op: SyncOperation, extra: Partial<ServerChange>, deviceId?: string): OpResult {
    const revision = this.revisions.get(op.documentId) ?? 0;
    const change: ServerChange = {
      documentId: op.documentId,
      path: this.currentPathOf(op.documentId),
      revision,
      operationId: op.operationId,
      type: op.type,
      deleted: op.type === 'delete',
      ...(deviceId ? { deviceId } : {}),
      ...extra,
    };
    this.log.push(change);
    const result: OpResult = { operationId: op.operationId, status: 'applied', documentId: op.documentId, revision };
    this.seen.set(op.operationId, result);
    return result;
  }

  /** 序列化完整服务器状态（JSON 持久化用；与 restoreSnapshot 配对）。 */
  serialize(): SyncServerSnapshot {
    return {
      revisions: [...this.revisions.entries()],
      contents: [...this.contents.entries()],
      paths: [...this.paths.entries()],
      tombstones: [...this.tombstones],
      // 保存后端可能异步序列化；快照不能继续接收下一次提交或外部修改。
      log: this.log.map((change) => ({ ...change })),
      seen: [...this.seen.entries()].map(([id, result]) => [id, { ...result }]),
      logOffset: this.logOffset,
    };
  }

  /** 恢复序列化状态（服务器重启延续版本与幂等记忆）。 */
  restoreSnapshot(snapshot: SyncServerSnapshot): void {
    this.revisions = new Map(snapshot.revisions);
    this.contents = new Map(snapshot.contents);
    this.paths = new Map(snapshot.paths);
    this.tombstones = new Set(snapshot.tombstones);
    this.log = snapshot.log.map((change) => ({ ...change }));
    this.seen = new Map(snapshot.seen.map(([id, result]) => [id, { ...result }]));
    this.logOffset = snapshot.logOffset ?? 0;
  }

  /** 当前日志条数（内部下标尺度；压缩自动触发用）。 */
  logLength(): number {
    return this.log.length;
  }

  /**
   * 压缩变更日志：超过 keepEntries 阈值时，以完整当前快照替换旧日志。
   * 新窗口从旧日志尾部开始，所有旧游标均从快照起点恢复；不把合成快照
   * 插入旧游标区间，也不在最新快照后拼接旧操作（可能含过期删除/改名）。
   * 游标落后到压缩点之前的客户端会被夹取到窗口起点，凭快照即可完整重建；
   * 引擎对重放幂等（内容一致只推进版本、本地无修改才覆盖、双方修改保留副本），
   * 快照的 deviceId 留空（不属于任何设备，不会被回声跳过）。
   * seen 幂等记忆同步封顶（极旧条目重放的副作用被引擎按版本幂等吸收）。
   */
  compactLog(options: { keepEntries?: number } = {}): { trimmed: number; snapshotEntries: number } {
    const keep = Math.max(1, options.keepEntries ?? 5000);
    if (this.log.length <= keep) return { trimmed: 0, snapshotEntries: 0 };
    const drop = this.log.length;
    const snapshot: ServerChange[] = [];
    // 按身份建立顺序重放。旧身份的改名或墓碑先释放原路径，后建身份才能接管该路径。
    for (const [documentId, revision] of this.revisions) {
      const path = this.currentPathOf(documentId);
      if (this.tombstones.has(documentId)) {
        snapshot.push({ documentId, path, revision, operationId: null, type: 'delete', deleted: true });
        continue;
      }
      const content = this.contents.get(documentId);
      if (content === undefined) continue;
      const attachmentHash = content.startsWith(ATTACHMENT_REF_PREFIX)
        ? content.slice(ATTACHMENT_REF_PREFIX.length)
        : undefined;
      snapshot.push({
        documentId,
        path,
        revision,
        operationId: null,
        type: 'upsert',
        deleted: false,
        ...(attachmentHash !== undefined ? { attachmentHash } : { content }),
      });
    }
    this.log = snapshot;
    this.logOffset += drop;
    const SEEN_CAP = 50_000;
    if (this.seen.size > SEEN_CAP) {
      const excess = this.seen.size - SEEN_CAP;
      let removed = 0;
      for (const key of this.seen.keys()) {
        if (removed >= excess) break;
        this.seen.delete(key);
        removed += 1;
      }
    }
    return { trimmed: drop, snapshotEntries: snapshot.length };
  }

  /**
   * 按游标拉取变化；cursor 为日志虚拟下标的字符串编码。游标落后于压缩窗口
   * 时夹取到窗口起点（起点是合成快照，见 compactLog）。
   */
  listChanges(cursor = '0', limit = 100): ChangePage {
    const virtual = Number.parseInt(cursor, 10) || 0;
    const start = Math.max(0, virtual - this.logOffset);
    const slice = this.log.slice(start, start + limit);
    const end = start + slice.length;
    return {
      cursor: String(end + this.logOffset),
      changes: slice,
      hasMore: end < this.log.length,
    };
  }

  content(documentId: string): string | undefined {
    return this.contents.get(documentId);
  }

  revision(documentId: string): number {
    return this.revisions.get(documentId) ?? 0;
  }

  isTombstoned(documentId: string): boolean {
    return this.tombstones.has(documentId);
  }

  path(documentId: string): string | undefined {
    return this.paths.get(documentId);
  }
}

/**
 * 客户端操作队列：本地待发送 op 的有界缓冲。
 * - operationId 去重（UI 重试不会重复入队）；
 * - 状态仅推进 pending → syncing → synced/conflict/failed；
 * - 冲突不清空队列：由上层生成冲突副本后重新基于新基线提交。
 */
export class OperationQueue {
  private readonly items = new Map<string, { op: SyncOperation; state: SyncState }>();

  enqueue(op: SyncOperation): void {
    if (!this.items.has(op.operationId)) {
      this.items.set(op.operationId, { op, state: 'pending' });
    }
  }

  get pending(): SyncOperation[] {
    return [...this.items.values()].filter((i) => i.state === 'pending' || i.state === 'failed').map((i) => i.op);
  }

  markSyncing(operationId: string): void {
    const item = this.items.get(operationId);
    if (item) item.state = 'syncing';
  }

  markDone(operationId: string, state: Extract<SyncState, 'synced' | 'conflict' | 'failed'>): void {
    const item = this.items.get(operationId);
    if (!item) return;
    item.state = state;
    if (state === 'synced') this.items.delete(operationId);
  }

  get size(): number {
    return this.items.size;
  }
}

export { SyncHttpClient, SyncHttpError } from './client.js';
export type { RegisteredDevice } from './client.js';
export {
  WorkspaceSyncEngine,
  sha256HexOf,
  type SyncEngineState,
  type SyncFileSource,
  type SyncReport,
  type SyncTransport,
} from './engine.js';
