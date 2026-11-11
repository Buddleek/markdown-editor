import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { InMemorySyncServer, type SyncOperation } from '@md/sync-core';
import { FileStateBackend, type PersistedStateJson, type SyncStateBackend } from '../src/backends.js';
import { SyncStore } from '../src/store.js';

const edit = (version: number): SyncOperation => ({
  operationId: `edit-${version}`, documentId: 'a.md', baseRevision: version - 1,
  type: 'upsert', payload: { content: `正文 ${version}` }, clientTime: version,
});

describe('异步持久化快照隔离', () => {
  it('后端等待写盘期间的新操作和设备撤销不能混入旧快照', async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let saved: PersistedStateJson | undefined;
    const backend: SyncStateBackend = {
      load: async () => null,
      save: async (state) => {
        entered();
        await pending;
        saved = structuredClone(state);
      },
    };
    const store = new SyncStore('unused', { state: backend });
    const firstDevice = store.registerDevice('第一台');
    store.server.applyOperation(edit(1));
    store.attachments.set('hash', { size: 3, committedAt: 1 });
    const saving = store.save();
    await started;
    store.server.applyOperation(edit(2));
    store.revoke(firstDevice.deviceId);
    store.registerDevice('第二台');
    store.attachments.get('hash')!.committedAt = 2;
    release();
    await saving;
    expect(saved!.devices).toHaveLength(1);
    expect(saved!.devices[0].revokedAt).toBeNull();
    expect(saved!.attachments.hash.committedAt).toBe(1);
    const recovered = new InMemorySyncServer();
    recovered.restoreSnapshot(saved!.server);
    expect(recovered.content('a.md')).toBe('正文 1');
    expect(recovered.revision('a.md')).toBe(1);
    expect(recovered.listChanges().changes).toHaveLength(1);
    expect(recovered.applyOperation(edit(2))).toMatchObject({ status: 'applied', revision: 2 });
    expect(recovered.listChanges().changes.map((change) => change.revision)).toEqual([1, 2]);
  });

  it('恢复及导出的快照与服务器内部日志、幂等结果相互隔离', () => {
    const original = new InMemorySyncServer();
    original.applyOperation(edit(1));
    const snapshot = original.serialize();
    const recovered = new InMemorySyncServer();
    recovered.restoreSnapshot(snapshot);
    snapshot.log[0].content = '外部修改';
    snapshot.seen[0][1].revision = 99;
    original.applyOperation(edit(2));
    expect(recovered.listChanges().changes.map((change) => change.content)).toEqual(['正文 1']);
    expect(recovered.applyOperation(edit(1))).toMatchObject({ status: 'duplicate', revision: 1 });
    expect(original.listChanges().changes[0].content).toBe('正文 1');
    expect(original.applyOperation(edit(1))).toMatchObject({ status: 'duplicate', revision: 1 });
  });

  it('状态文件读取故障必须报错，不能冒充没有历史数据的首次启动', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sync-state-load-'));
    try {
      const backend = new FileStateBackend(dir);
      expect(await backend.load()).toBeNull();
      await mkdir(backend.stateFile);
      await expect(backend.load()).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
