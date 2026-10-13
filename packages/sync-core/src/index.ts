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
  /** upsert: { content, encoding? }；rename: { toPath } */
  payload: { content?: string; toPath?: string };
  /** 客户端时间仅用于排序展示，绝不用于版本判定 */
  clientTime: number;
}

export type OpStatus = 'applied' | 'duplicate' | 'conflict' | 'rejected';

export interface OpResult {
  operationId: string;
  status: OpStatus;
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
}

export interface ServerChange {
  documentId: string;
  revision: number;
  operationId: string | null;
  type: OpType | 'create';
  content?: string;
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

  /** 版本号按文档递增：baseRevision 是文档级基线，不是全局日志序号。 */
  private bumpRevision(documentId: string): number {
    const next = (this.revisions.get(documentId) ?? 0) + 1;
    this.revisions.set(documentId, next);
    return next;
  }

  applyOperation(op: SyncOperation, meta?: { deviceId?: string }): OpResult {
    const prior = this.seen.get(op.operationId);
    if (prior) return { ...prior, status: prior.status === 'applied' ? 'duplicate' : prior.status };

    const current = this.revisions.get(op.documentId) ?? 0;
    if (op.baseRevision !== current) {
      const result: OpResult = {
        operationId: op.operationId,
        status: 'conflict',
        serverRevision: current,
        reason: `基线版本不匹配：客户端基于 ${op.baseRevision}，服务器为 ${current}`,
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
      if (!op.payload.toPath) {
        const rejected: OpResult = { operationId: op.operationId, status: 'rejected', reason: '缺少 toPath' };
        this.seen.set(op.operationId, rejected);
        return rejected;
      }
      this.paths.set(op.documentId, op.payload.toPath);
      this.bumpRevision(op.documentId);
      return this.commit(op, { toPath: op.payload.toPath }, meta?.deviceId);
    }

    // upsert
    if (typeof op.payload.content !== 'string') {
      const rejected: OpResult = { operationId: op.operationId, status: 'rejected', reason: '缺少 content' };
      this.seen.set(op.operationId, rejected);
      return rejected;
    }
    this.tombstones.delete(op.documentId);
    this.contents.set(op.documentId, op.payload.content);
    this.bumpRevision(op.documentId);
    return this.commit(op, { content: op.payload.content }, meta?.deviceId);
  }

  private commit(op: SyncOperation, extra: Partial<ServerChange>, deviceId?: string): OpResult {
    const revision = this.revisions.get(op.documentId) ?? 0;
    const change: ServerChange = {
      documentId: op.documentId,
      revision,
      operationId: op.operationId,
      type: op.type,
      deleted: op.type === 'delete',
      ...(deviceId ? { deviceId } : {}),
      ...extra,
    };
    this.log.push(change);
    const result: OpResult = { operationId: op.operationId, status: 'applied', revision };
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
      log: this.log,
      seen: [...this.seen.entries()],
    };
  }

  /** 恢复序列化状态（服务器重启延续版本与幂等记忆）。 */
  restoreSnapshot(snapshot: SyncServerSnapshot): void {
    this.revisions = new Map(snapshot.revisions);
    this.contents = new Map(snapshot.contents);
    this.paths = new Map(snapshot.paths);
    this.tombstones = new Set(snapshot.tombstones);
    this.log = snapshot.log;
    this.seen = new Map(snapshot.seen);
  }

  /** 按游标拉取变化；cursor 为日志下标的字符串编码。 */
  listChanges(cursor = '0', limit = 100): ChangePage {
    const start = Number.parseInt(cursor, 10) || 0;
    const slice = this.log.slice(start, start + limit);
    const end = start + slice.length;
    return {
      cursor: String(end),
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
