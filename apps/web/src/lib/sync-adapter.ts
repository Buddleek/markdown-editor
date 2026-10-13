import { WorkspaceSyncEngine, SyncHttpClient, type SyncFileSource, type SyncReport } from '@md/sync-core';
import type { WorkspaceService } from '@md/workspace-core';

/** 把 WorkspaceService 适配为同步引擎的文件源（正文 + 附件全部纳入同步）。 */
export function workspaceAsSyncSource(ws: WorkspaceService): SyncFileSource {
  return {
    async listFiles() {
      const files = await ws.listFiles();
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

/** 执行一次同步；返回报告。抛出的错误由调用方提示。 */
export async function runSync(ws: WorkspaceService, options: { serverUrl: string; deviceId: string; token: string }): Promise<SyncReport> {
  const client = new SyncHttpClient(options.serverUrl, options.token);
  const engine = new WorkspaceSyncEngine(workspaceAsSyncSource(ws), client, options.deviceId);
  return engine.syncNow();
}
