import { describe, expect, it } from 'vitest';
import { InMemorySyncServer, WorkspaceSyncEngine, type SyncFileSource } from '../src/index.js';

// ---------- 内存文件源 ----------

function memSource(initial: Record<string, string> = {}): SyncFileSource & { files: Map<string, Uint8Array>; meta: Map<string, unknown> } {
  const files = new Map<string, Uint8Array>();
  const meta = new Map<string, unknown>();
  const enc = (s: string) => new TextEncoder().encode(s);
  for (const [p, text] of Object.entries(initial)) files.set(p, enc(text));
  return {
    files,
    meta,
    async listFiles() {
      return [...files.entries()].map(([path, bytes]) => ({ path, bytes }));
    },
    async writeFile(path, bytes) {
      files.set(path, bytes);
    },
    async removeFile(path) {
      files.delete(path);
    },
    async existingPaths() {
      return new Set(files.keys());
    },
    async readMeta<T>(key: string) {
      return meta.get(key) as T | undefined;
    },
    async writeMeta(key: string, value: unknown) {
      meta.set(key, value);
    },
  };
}

function serverTransport(server: InMemorySyncServer, deviceId: string) {
  return {
    applyOperation: (op: Parameters<InMemorySyncServer['applyOperation']>[0]) =>
      Promise.resolve(server.applyOperation(op, { deviceId })),
    listChanges: (cursor?: string, limit?: number) => Promise.resolve(server.listChanges(cursor ?? '0', limit ?? 200)),
  };
}

const OTHER = 'device-other';
const SELF = 'device-self';

describe('WorkspaceSyncEngine（计划书 6.3 最小闭环）', () => {
  it('新增/修改推送：内容进入服务器且游标推进', async () => {
    const server = new InMemorySyncServer();
    const source = memSource({ 'notes/a.md': '# 第一版' });
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, SELF), SELF);

    const report = await engine.syncNow();
    expect(report.pushed).toBe(1);
    expect(report.errors).toEqual([]);
    expect(server.content('notes/a.md')).toBe('# 第一版');

    // 修改后再次同步：只推送变更
    source.files.set('notes/a.md', new TextEncoder().encode('# 第二版'));
    const report2 = await engine.syncNow();
    expect(report2.pushed).toBe(1);
    expect(server.content('notes/a.md')).toBe('# 第二版');

    // 无变化：重复同步零推送
    const report3 = await engine.syncNow();
    expect(report3.pushed).toBe(0);
  });

  it('删除走墓碑；改名以相同哈希识别走 rename 协议', async () => {
    const server = new InMemorySyncServer();
    const source = memSource({ 'a.md': '内容', 'b.md': '要改名' });
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, SELF), SELF);
    await engine.syncNow();

    // 改名（内容不变）→ rename
    source.files.delete('b.md');
    source.files.set('c.md', new TextEncoder().encode('要改名'));
    const r1 = await engine.syncNow();
    expect(r1.renamed).toBe(1);
    expect(server.path('b.md')).toBe('c.md');

    // 删除 → 墓碑
    source.files.delete('a.md');
    const r2 = await engine.syncNow();
    expect(r2.deleted).toBe(1);
    expect(server.isTombstoned('a.md')).toBe(true);
  });

  it('拉取远端新增与修改（其他设备的变更被应用）', async () => {
    const server = new InMemorySyncServer();
    const source = memSource({});
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, SELF), SELF);

    // 其他设备写入
    server.applyOperation(
      { operationId: 'o1', documentId: '远端.md', baseRevision: 0, type: 'upsert', payload: { content: '远端内容' }, clientTime: 0 },
      { deviceId: OTHER },
    );
    const report = await engine.syncNow();
    expect(report.pulled).toBe(1);
    expect(new TextDecoder().decode(source.files.get('远端.md')!)).toBe('远端内容');

    // 自己的回声不再重复应用：推送后同步计数不虚增
    source.files.set('本地.md', new TextEncoder().encode('本地写入'));
    const r2 = await engine.syncNow();
    expect(r2.pushed).toBe(1);
    const r3 = await engine.syncNow();
    expect(r3.pulled).toBe(0);
    expect(r3.pushed).toBe(0);
  });

  it('双向修改冲突：保留双方——本地保持原路径，云端版本入副本（SYNC-03）', async () => {
    const server = new InMemorySyncServer();
    const source = memSource({ 'x.md': '基线' });
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, SELF), SELF);
    await engine.syncNow(); // 基线已推（rev1）

    // 本地修改（未推送）
    source.files.set('x.md', new TextEncoder().encode('本地的新版本'));
    // 其他设备基于 rev1 提交不同内容（先拉取基线再提交，拿到 rev2）
    server.applyOperation(
      { operationId: 'o-other', documentId: 'x.md', baseRevision: 1, type: 'upsert', payload: { content: '云端的新版本' }, clientTime: 0 },
      { deviceId: OTHER },
    );

    const report = await engine.syncNow();
    expect(report.conflicts).toHaveLength(1);
    expect(report.conflicts[0].path).toBe('x.md');
    // 双方内容都保留
    expect(new TextDecoder().decode(source.files.get('x.md')!)).toBe('本地的新版本');
    const conflictPath = report.conflicts[0].conflictPath;
    expect(new TextDecoder().decode(source.files.get(conflictPath)!)).toBe('云端的新版本');
    // 状态推进：本地基线已是服务器最新（rev2），未合并不再重复产生副本
    const again = await engine.syncNow();
    expect(again.conflicts).toHaveLength(0);
    // 用户合并后（内容变化）以新基线推送成功
    source.files.set('x.md', new TextEncoder().encode('合并后的内容'));
    const merged = await engine.syncNow();
    expect(merged.pushed).toBe(1);
    expect(server.content('x.md')).toBe('合并后的内容');
  });

  it('远端删除：本地未修改则删除；本地有修改则保留并提示', async () => {
    const server = new InMemorySyncServer();
    const source = memSource({ '未修改.md': '同', '有修改.md': '原版' });
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, SELF), SELF);
    await engine.syncNow();

    // 首次同步后本地修改其中一个文件（尚未推送）
    source.files.set('有修改.md', new TextEncoder().encode('改过'));

    server.applyOperation({ operationId: 'od1', documentId: '未修改.md', baseRevision: 1, type: 'delete', payload: {}, clientTime: 0 }, { deviceId: OTHER });
    server.applyOperation({ operationId: 'od2', documentId: '有修改.md', baseRevision: 1, type: 'delete', payload: {}, clientTime: 0 }, { deviceId: OTHER });

    const report = await engine.syncNow();
    expect(report.deleted).toBe(1);
    expect(source.files.has('未修改.md')).toBe(false);
    expect(source.files.has('有修改.md')).toBe(true);
    expect(report.errors.some((e) => e.includes('有修改.md'))).toBe(true);
  });
});
