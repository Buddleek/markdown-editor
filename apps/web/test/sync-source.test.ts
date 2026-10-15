import { describe, expect, it } from 'vitest';
import { InMemorySyncServer, WorkspaceSyncEngine } from '@md/sync-core';
import type { WorkspaceService } from '@md/workspace-core';
import { workspaceAsSyncSource } from '../src/lib/sync-adapter.js';

describe('工作区同步快照', () => {
  it.each(['../outside.md', '/absolute.md', 'C:/outside.md', '.md-editor/workspace-id', 'notes/../outside.md', 'notes\\outside.md'])(
    '不可信远端路径 %s 不能进入文件系统', async (path) => {
      let writes = 0;
      const source = workspaceAsSyncSource({ storage: {
        write: async () => { writes++; }, remove: async () => { writes++; },
      } } as unknown as WorkspaceService);
      await expect(source.writeFile(path, new Uint8Array())).rejects.toThrow();
      await expect(source.removeFile(path)).rejects.toThrow();
      expect(writes).toBe(0);
    },
  );
  it('文件读取失败必须中止同步，不能把暂时不可读的文件推送为删除', async () => {
    const server = new InMemorySyncServer();
    const meta = new Map<string, unknown>();
    let unreadable = false;
    const ws = {
      listAllFiles: async () => [{ path: 'important.md' }],
      storage: {
        read: async () => {
          if (unreadable) throw new Error('读取被暂时拒绝');
          return new TextEncoder().encode('重要正文');
        },
      },
      metadata: {
        get: async (key: string) => structuredClone(meta.get(key)),
        set: async (key: string, value: unknown) => { meta.set(key, structuredClone(value)); },
      },
    } as unknown as WorkspaceService;
    const engine = new WorkspaceSyncEngine(workspaceAsSyncSource(ws), {
      applyOperation: async (op) => server.applyOperation(op),
      listChanges: async (cursor, limit) => server.listChanges(cursor, limit),
    }, 'a');
    await engine.syncNow();
    unreadable = true;
    await expect(engine.syncNow()).rejects.toThrow('读取被暂时拒绝');
    expect(server.isTombstoned('important.md')).toBe(false);
    expect(server.content('important.md')).toBe('重要正文');
  });
});
