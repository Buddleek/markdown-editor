import { WorkspaceSyncEngine, SyncHttpClient, sha256HexOf, type SyncFileSource, type SyncReport } from '@md/sync-core';
import type { WorkspaceService } from '@md/workspace-core';

/** 把 WorkspaceService 适配为同步引擎的文件源（正文 + 附件全部纳入同步）。 */
export function workspaceAsSyncSource(ws: WorkspaceService): SyncFileSource {
  return {
    async listFiles() {
      // P2-8：目录条目超过遍历上限时列表不完整——把缺失文件当作删除推送
      // 会误删其他设备上的内容。标志由本次 listFiles 内部的 walk 置位，
      // 因此必须**先列举再检查**（提前检查读到的是上一次的结果，防线失效）。
      const files = await ws.listFiles();
      const storage = ws.storage as { isListTruncated?: () => boolean };
      if (typeof storage.isListTruncated === 'function' && storage.isListTruncated()) {
        throw new Error('工作区条目超过遍历上限（5000），文件列表不完整，已拒绝同步以防止误删');
      }
      const out: Array<{ path: string; bytes: Uint8Array }> = [];
      for (const file of files) {
        try {
          out.push({ path: file.path, bytes: await ws.storage.read(file.path) });
        } catch {
          // 文件可能在列举后被删除，跳过
        }
      }
      return out;
    },
    writeFile: (path, bytes) => ws.storage.write(path, bytes).then(() => undefined),
    removeFile: (path) => ws.storage.remove(path),
    existingPaths: async () => new Set((await ws.listFiles()).map((f) => f.path)),
    readMeta: <T,>(key: string) => ws.metadata.get<T>(key),
    writeMeta: (key: string, value: unknown) => ws.metadata.set(key, value),
  };
}

/**
 * 执行一次同步；返回报告。
 * 互斥：同一时刻只允许一个同步在执行（自动后台与手动入口共用）；
 * 已有同步在跑时返回 null，调用方应安静跳过而不是排队或报错。
 * 抛出的错误由调用方提示。
 */
let syncInFlight = false;

export function isSyncRunning(): boolean {
  return syncInFlight;
}

export async function runSync(
  ws: WorkspaceService,
  options: { serverUrl: string; deviceId: string; token: string },
): Promise<SyncReport | null> {
  if (syncInFlight) return null;
  syncInFlight = true;
  try {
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
  } finally {
    syncInFlight = false;
  }
}
