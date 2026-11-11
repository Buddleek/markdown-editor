import { describe, expect, it } from 'vitest';
import { InMemorySyncServer, WorkspaceSyncEngine } from '@md/sync-core';
import type { WorkspaceService } from '@md/workspace-core';
import { workspaceAsSyncSource } from '../src/lib/sync-adapter.js';

describe('工作区同步快照', () => {
  it('已收到响应但仍等待本地快照时停用，不再写正文或推进游标', async () => {
    const controller = new AbortController();
    let listings = 0;
    let writes = 0;
    const ws = {
      listAllFiles: async () => {
        if (++listings > 1) controller.abort();
        return [];
      },
      storage: { write: async () => { writes++; } },
      metadata: { get: async () => undefined, set: async () => { if (controller.signal.aborted) writes++; } },
    } as unknown as WorkspaceService;
    const source = workspaceAsSyncSource(ws, 'server/device', () => controller.signal.throwIfAborted());
    const engine = new WorkspaceSyncEngine(source, {
      applyOperation: async () => { throw new Error('不应推送'); },
      listChanges: async () => ({ cursor: '1', hasMore: false, changes: [{
        documentId: 'remote.md', path: 'remote.md', content: '远端正文', deleted: false,
        type: 'upsert', revision: 1, operationId: 'remote', deviceId: 'remote',
      }] }),
    }, 'local');
    await expect(engine.syncNow()).rejects.toThrow();
    expect(controller.signal.aborted).toBe(true);
    expect(writes).toBe(0);
  });
  it('连接不同服务器或重新注册设备时，不复用旧同步游标与文件基线', async () => {
    const first = new InMemorySyncServer();
    const second = new InMemorySyncServer();
    const meta = new Map<string, unknown>();
    const ws = {
      listAllFiles: async () => [{ path: 'draft.md' }],
      storage: { read: async () => new TextEncoder().encode('本地文稿') },
      metadata: {
        get: async (key: string) => structuredClone(meta.get(key)),
        set: async (key: string, value: unknown) => { meta.set(key, structuredClone(value)); },
      },
    } as unknown as WorkspaceService;
    for (const [server, key] of [[first, 'server-a/device-a'], [second, 'server-b/device-b']] as const) {
      const engine = new WorkspaceSyncEngine(workspaceAsSyncSource(ws, key), {
        applyOperation: async (op) => server.applyOperation(op),
        listChanges: async (cursor, limit) => server.listChanges(cursor, limit),
      }, 'local');
      await engine.syncNow();
      expect(server.content('draft.md')).toBe('本地文稿');
    }
    expect(meta.size).toBe(2);
  });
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
