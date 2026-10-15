import { WorkspaceSyncEngine, SyncHttpClient, isSafeSyncPath, sha256HexOf, type SyncFileSource, type SyncReport } from '@md/sync-core';
import type { WorkspaceService } from '@md/workspace-core';

/** 把 WorkspaceService 适配为同步引擎的文件源（正文 + 附件全部纳入同步）。 */
export function workspaceAsSyncSource(ws: WorkspaceService): SyncFileSource {
  const checkedPath = (path: string): string => {
    if (!isSafeSyncPath(path)) throw new Error(`拒绝同步无效或应用私有路径：${path}`);
    return path;
  };
  return {
    async listFiles() {
      // P3（>5000 条目）：同步用完整列举 listAllFiles（无截断上限）——
      // 截断列表会把缺失文件当作删除推送、误删其他设备内容（P2-8 的根因）；
      // UI 文件树仍走 listFiles() 的截断保护，两者各司其职。
      const files = await ws.listAllFiles();
      const out: Array<{ path: string; bytes: Uint8Array }> = [];
      for (const file of files) {
        // 任何不完整快照都不能进入删除判定：权限、锁定或临时 I/O 故障
        // 不能被解释成用户删除。列举后真的删除了文件也留到下一轮重试。
        out.push({ path: file.path, bytes: await ws.storage.read(file.path) });
      }
      return out;
    },
    // 远端服务及其旧日志均是不可信输入，在最后写入边界再次校验。
    writeFile: async (path, bytes) => { await ws.storage.write(checkedPath(path), bytes); },
    removeFile: async (path) => { await ws.storage.remove(checkedPath(path)); },
    existingPaths: async () => new Set((await ws.listAllFiles()).map((f) => f.path)),
    readMeta: <T,>(key: string) => ws.metadata.get<T>(key),
    writeMeta: (key: string, value: unknown) => ws.metadata.set(key, value),
  };
}

/**
 * 执行一次同步；返回报告。
 * 互斥：同一时刻只允许一个同步在执行（自动后台与手动入口共用），且互斥是
 * **跨标签页**的（Web Locks API，同源共享）；已有同步在跑时返回 null，
 * 调用方应安静跳过而不是排队或报错。抛出的错误由调用方提示。
 */
const SYNC_LOCK_NAME = 'md-editor-sync';

/** Web Locks 的最小结构类型（lib.dom 版本差异下保持自包含）。 */
interface SyncLockManager {
  request<R>(
    name: string,
    options: { ifAvailable: true },
    callback: (lock: unknown | null) => Promise<R>,
  ): Promise<R>;
}

function syncLockManager(): SyncLockManager | null {
  if (typeof navigator === 'undefined') return null;
  return (navigator as { locks?: SyncLockManager }).locks ?? null;
}

let syncInFlight = false;

export function isSyncRunning(): boolean {
  return syncInFlight;
}

/**
 * 同步互斥执行：优先 Web Locks（跨标签页，ifAvailable 非阻塞）；
 * 环境不支持时退回进程内布尔（单标签页语义，与历史行为一致）。
 * work 结果原样返回；锁不可得时返回 null。isSyncRunning 在两条路径下都成立。
 */
export async function runWithSyncMutex(work: () => Promise<SyncReport | null>): Promise<SyncReport | null> {
  const locks = syncLockManager();
  if (!locks) {
    if (syncInFlight) return null;
    syncInFlight = true;
    try {
      return await work();
    } finally {
      syncInFlight = false;
    }
  }
  return locks.request(SYNC_LOCK_NAME, { ifAvailable: true }, async (lock) => {
    if (!lock) return null;
    // 同标签页重入兜底：个别实现的同刻双请求可能双双获得锁
    if (syncInFlight) return null;
    syncInFlight = true;
    try {
      return await work();
    } finally {
      syncInFlight = false;
    }
  });
}

export async function runSync(
  ws: WorkspaceService,
  options: { serverUrl: string; deviceId: string; token: string },
): Promise<SyncReport | null> {
  return runWithSyncMutex(async () => {
    const client = new SyncHttpClient(options.serverUrl, options.token);
    // SyncHttpClient.uploadAttachment 带 hash 参数（三段式），在此适配为
    // 传输接口的 uploadAttachment(bytes)（哈希本地计算）
    const transport = {
      applyOperation: (op: Parameters<SyncHttpClient['applyOperation']>[0], meta?: { deviceId?: string }) =>
        client.applyOperation(op, meta),
      listChanges: (cursor?: string, limit?: number) => client.listChanges(cursor, limit),
      uploadAttachment: async (bytes: Uint8Array) => {
        const hash = await sha256HexOf(bytes);
        await client.uploadAttachment(hash, bytes);
        return hash;
      },
      downloadAttachment: (hash: string) => client.downloadAttachment(hash),
    };
    const engine = new WorkspaceSyncEngine(workspaceAsSyncSource(ws), transport, options.deviceId);
    return await engine.syncNow();
  });
}
