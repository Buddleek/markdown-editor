import { describe, expect, it } from 'vitest';
import { InMemorySyncServer, WorkspaceSyncEngine, parseAttachmentRef, sha256HexOf, type SyncEngineState, type SyncFileSource } from '../src/index.js';

// ---------- 内存文件源 ----------

function memSource(initial: Record<string, string> = {}): SyncFileSource & { files: Map<string, Uint8Array>; meta: Map<string, unknown> } {
  const files = new Map<string, Uint8Array>();
  const meta = new Map<string, unknown>();
  const enc = (s: string) => new TextEncoder().encode(s);
  const unchanged = (path: string, expected: Uint8Array | null) => {
    const current = files.get(path);
    return expected === null ? !current : Boolean(current && current.length === expected.length && current.every((byte, i) => byte === expected[i]));
  };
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
    async writeFileIfUnchanged(path, bytes, expected) {
      if (!unchanged(path, expected)) return false;
      files.set(path, bytes);
      return true;
    },
    async removeFileIfUnchanged(path, expected) {
      if (!unchanged(path, expected)) return false;
      files.delete(path);
      return true;
    },
    async moveFileIfUnchanged(from, to, expected) {
      if (!unchanged(from, expected) || files.has(to)) return false;
      files.set(to, expected);
      files.delete(from);
      return true;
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

/** 共享附件存储（模拟服务端附件寻址存储）+ 按设备生成传输。 */
function makeAttachmentTransports(server: InMemorySyncServer) {
  const attachments = new Map<string, Uint8Array>();
  const make = (deviceId: string) => ({
    ...serverTransport(server, deviceId),
    uploadAttachment: async (bytes: Uint8Array) => {
      const h = await sha256HexOf(bytes);
      attachments.set(h, bytes);
      return h;
    },
    downloadAttachment: async (h: string) => {
      const b = attachments.get(h);
      if (!b) throw new Error(`附件不存在：${h}`);
      return b;
    },
  });
  return { attachments, make };
}

describe('同步恢复与日志重放回归', () => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  it.each(['__proto__', 'constructor', 'toString'])('原型同名文件 %s 可正常双向同步并保存基线', async (path) => {
    const server = new InMemorySyncServer();
    const sourceA = memSource({ [path]: '第一稿' });
    const sourceB = memSource();
    const engineA = new WorkspaceSyncEngine(sourceA, serverTransport(server, 'a'), 'a');
    const engineB = new WorkspaceSyncEngine(sourceB, serverTransport(server, 'b'), 'b');
    expect((await engineA.syncNow()).errors).toEqual([]);
    expect((await engineB.syncNow()).errors).toEqual([]);
    expect(dec.decode(sourceB.files.get(path))).toBe('第一稿');
    sourceB.files.set(path, enc.encode('第二稿'));
    expect((await engineB.syncNow()).pushed).toBe(1);
    expect((await engineA.syncNow()).errors).toEqual([]);
    expect(dec.decode(sourceA.files.get(path))).toBe('第二稿');
    expect((await engineA.syncNow()).pushed).toBe(0);
  });

  it('远端删除期间新增的本地编辑不能被删除，游标保留供重试', async () => {
    const server = new InMemorySyncServer();
    const source = memSource({ 'a.md': '初稿' });
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, 'a'), 'a');
    await engine.syncNow();
    const cursor = (source.meta.get('sync') as SyncEngineState).cursor;
    server.applyOperation({ operationId: 'remote-delete', documentId: 'a.md', baseRevision: 1,
      type: 'delete', payload: {}, clientTime: 0 }, { deviceId: 'b' });
    const remove = source.removeFileIfUnchanged!;
    source.removeFileIfUnchanged = async (path, expected) => {
      source.files.set(path, enc.encode('删除检查后的新编辑'));
      return remove(path, expected);
    };
    const report = await engine.syncNow();
    expect(report.deleted).toBe(0);
    expect(report.errors).toHaveLength(1);
    expect(dec.decode(source.files.get('a.md'))).toBe('删除检查后的新编辑');
    expect((source.meta.get('sync') as SyncEngineState).cursor).toBe(cursor);
  });

  it.each(['rename', 'snapshot'] as const)('%s 路径迁移不能覆盖检查后新建的目标文件', async (mode) => {
    const server = new InMemorySyncServer();
    const source = memSource({ 'a.md': '初稿' });
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, 'a'), 'a');
    await engine.syncNow();
    const cursor = (source.meta.get('sync') as SyncEngineState).cursor;
    server.applyOperation({ operationId: 'remote-move', documentId: 'a.md', baseRevision: 1,
      type: 'rename', payload: { toPath: 'b.md' }, clientTime: 0 }, { deviceId: 'b' });
    if (mode === 'snapshot') server.compactLog({ keepEntries: 1 });
    const move = source.moveFileIfUnchanged!;
    source.moveFileIfUnchanged = async (from, to, expected) => {
      source.files.set(to, enc.encode('刚新建的另一份正文'));
      return move(from, to, expected);
    };
    const report = await engine.syncNow();
    expect(report.errors).toHaveLength(1);
    expect(dec.decode(source.files.get('a.md'))).toBe('初稿');
    expect(dec.decode(source.files.get('b.md'))).toBe('刚新建的另一份正文');
    expect((source.meta.get('sync') as SyncEngineState).cursor).toBe(cursor);
    expect((source.meta.get('sync') as SyncEngineState).files['b.md']).toBeUndefined();
    source.moveFileIfUnchanged = move;
    source.files.delete('b.md');
    expect((await engine.syncNow()).errors).toEqual([]);
    expect(source.files.has('a.md')).toBe(false);
    expect(dec.decode(source.files.get('b.md'))).toBe('初稿');
  });

  it('远端改名检查后的编辑保留在原路径，重试时完整迁移', async () => {
    const server = new InMemorySyncServer();
    const source = memSource({ 'a.md': '初稿' });
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, 'a'), 'a');
    await engine.syncNow();
    server.applyOperation({ operationId: 'remote-move', documentId: 'a.md', baseRevision: 1,
      type: 'rename', payload: { toPath: 'b.md' }, clientTime: 0 }, { deviceId: 'b' });
    const move = source.moveFileIfUnchanged!;
    source.moveFileIfUnchanged = async (from, to, expected) => {
      source.files.set(from, enc.encode('改名检查后的新编辑'));
      return move(from, to, expected);
    };
    expect((await engine.syncNow()).errors).toHaveLength(1);
    expect(source.files.has('b.md')).toBe(false);
    expect(dec.decode(source.files.get('a.md'))).toBe('改名检查后的新编辑');
    source.moveFileIfUnchanged = move;
    await engine.syncNow();
    await engine.syncNow();
    expect(source.files.has('a.md')).toBe(false);
    expect(dec.decode(source.files.get('b.md'))).toBe('改名检查后的新编辑');
    expect(server.content('a.md')).toBe('改名检查后的新编辑');
  });

  it('冲突副本写入时遇到新文件会重新选名，不覆盖原文件', async () => {
    const server = new InMemorySyncServer();
    const source = memSource({ 'a.md': '初稿' });
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, 'a'), 'a');
    await engine.syncNow();
    server.applyOperation({ operationId: 'remote-edit', documentId: 'a.md', baseRevision: 1,
      type: 'upsert', payload: { content: '远端正文' }, clientTime: 0 }, { deviceId: 'b' });
    source.files.set('a.md', enc.encode('本地正文'));
    const write = source.writeFileIfUnchanged!;
    let occupied: string | undefined;
    source.writeFileIfUnchanged = async (path, bytes, expected) => {
      if (expected === null && !occupied) {
        occupied = path;
        source.files.set(path, enc.encode('用户刚建的文件'));
      }
      return write(path, bytes, expected);
    };
    const report = await engine.syncNow();
    expect(report.errors).toEqual([]);
    expect(report.conflicts).toHaveLength(1);
    expect(report.conflicts[0].conflictPath).not.toBe(occupied);
    expect(dec.decode(source.files.get(occupied!))).toBe('用户刚建的文件');
    expect(dec.decode(source.files.get(report.conflicts[0].conflictPath))).toBe('远端正文');
  });

  it('超过一万条日志时冲突副本仍取到当前最新版本', async () => {
    const server = new InMemorySyncServer();
    const source = memSource({ 'a.md': '初稿' });
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, 'a'), 'a');
    await engine.syncNow();
    for (let revision = 1; revision <= 10_005; revision++) {
      server.applyOperation({ operationId: `update-${revision}`, documentId: 'a.md', baseRevision: revision,
        type: 'upsert', payload: { content: `远端第 ${revision} 稿` }, clientTime: 0 }, { deviceId: 'b' });
    }
    source.files.set('a.md', enc.encode('本地独有稿'));
    const report = await engine.syncNow();
    expect(report.conflicts).toHaveLength(1);
    expect(dec.decode(source.files.get(report.conflicts[0].conflictPath))).toBe('远端第 10005 稿');
  });

  it('附件下载暂时失败后，同一设备下一轮仍能重试该变更', async () => {
    const server = new InMemorySyncServer();
    const { make } = makeAttachmentTransports(server);
    const sourceA = memSource();
    const bytes = new Uint8Array([0xff, 0x89, 0x00]);
    sourceA.files.set('assets/a.png', bytes);
    await new WorkspaceSyncEngine(sourceA, make('a'), 'a').syncNow();
    const sourceB = memSource();
    const failed = await new WorkspaceSyncEngine(sourceB, {
      ...make('b'), downloadAttachment: async () => { throw new Error('暂时断网'); },
    }, 'b').syncNow();
    expect(failed.errors).toHaveLength(1);
    const retried = await new WorkspaceSyncEngine(sourceB, make('b'), 'b').syncNow();
    expect(retried.errors).toEqual([]);
    expect(sourceB.files.get('assets/a.png')).toEqual(bytes);
  });

  it('已经应用的旧删除重放不能删除较新版本', async () => {
    const source = memSource({ 'a.md': '复活后的新版本' });
    source.meta.set('sync', { cursor: '0', files: {
      'a.md': { hash: await sha256HexOf(source.files.get('a.md')!), revision: 3 },
    } });
    const report = await new WorkspaceSyncEngine(source, {
      applyOperation: async () => { throw new Error('不应推送'); },
      listChanges: async () => ({ cursor: '1', hasMore: false, changes: [{
        documentId: 'a.md', revision: 2, operationId: null, type: 'delete', deleted: true,
      }] }),
    }, 'b').syncNow();
    expect(report.deleted).toBe(0);
    expect(dec.decode(source.files.get('a.md'))).toBe('复活后的新版本');
  });

  it('远端 rename 更新基线，同路径重放不删除文件', async () => {
    const server = new InMemorySyncServer();
    server.applyOperation({ operationId: 'create', documentId: 'a.md', baseRevision: 0,
      type: 'upsert', payload: { content: '原稿' }, clientTime: 0 });
    const source = memSource();
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, 'b'), 'b');
    await engine.syncNow();
    server.applyOperation({ operationId: 'rename', documentId: 'a.md', baseRevision: 1,
      type: 'rename', payload: { toPath: 'b.md' }, clientTime: 0 });
    await engine.syncNow();
    expect((source.meta.get('sync') as { files: Record<string, { revision: number }> }).files['b.md'].revision).toBe(2);
    server.compactLog({ keepEntries: 1 });
    await engine.syncNow();
    expect(dec.decode(source.files.get('b.md'))).toBe('原稿');
    source.files.set('b.md', enc.encode('改名后编辑'));
    const saved = await engine.syncNow();
    expect(saved.conflicts).toEqual([]);
    expect(server.content('a.md')).toBe('改名后编辑');
  });

  it('多轮日志压缩后新设备按当前路径恢复改名文档', async () => {
    const server = new InMemorySyncServer();
    server.applyOperation({ operationId: 'create', documentId: 'old.md', baseRevision: 0,
      type: 'upsert', payload: { content: '最终正文' }, clientTime: 0 });
    server.applyOperation({ operationId: 'rename', documentId: 'old.md', baseRevision: 1,
      type: 'rename', payload: { toPath: 'notes/new.md' }, clientTime: 0 });
    for (let i = 0; i < 3; i++) {
      server.applyOperation({ operationId: `noise-${i}`, documentId: 'noise.md', baseRevision: i,
        type: 'upsert', payload: { content: `noise-${i}` }, clientTime: 0 });
      server.compactLog({ keepEntries: 1 });
    }
    const source = memSource();
    const report = await new WorkspaceSyncEngine(source, serverTransport(server, 'new-device'), 'new-device').syncNow();
    expect(report.errors).toEqual([]);
    expect(source.files.has('old.md')).toBe(false);
    expect(dec.decode(source.files.get('notes/new.md'))).toBe('最终正文');
  });

  it('文本同步保留 UTF-8 BOM 字节', async () => {
    const server = new InMemorySyncServer();
    const sourceA = memSource({ 'bom.md': '\ufeff# 中文\r\n' });
    await new WorkspaceSyncEngine(sourceA, serverTransport(server, 'a'), 'a').syncNow();
    const sourceB = memSource();
    await new WorkspaceSyncEngine(sourceB, serverTransport(server, 'b'), 'b').syncNow();
    expect(sourceB.files.get('bom.md')).toEqual(sourceA.files.get('bom.md'));
  });
});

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

  it('冲突副本基线为 0：用户编辑副本后可以正常推送（不再死循环冲突）', async () => {
    const server = new InMemorySyncServer();
    const source = memSource({ 'x.md': '基线' });
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, SELF), SELF);
    await engine.syncNow();

    source.files.set('x.md', new TextEncoder().encode('本地的新版本'));
    server.applyOperation(
      { operationId: 'o-other', documentId: 'x.md', baseRevision: 1, type: 'upsert', payload: { content: '云端的新版本' }, clientTime: 0 },
      { deviceId: OTHER },
    );
    const report = await engine.syncNow();
    expect(report.conflicts).toHaveLength(1);
    const conflictPath = report.conflicts[0].conflictPath;

    // 用户决定采用云端版本：编辑副本（模拟手动合并）后再次同步应推送成功
    source.files.set(conflictPath, new TextEncoder().encode('云端的新版本（已合并）'));
    const merged = await engine.syncNow();
    // 待上传的本地主稿与合并后的副本都会被推送（本地稿不再被基线错误扣住）
    expect(merged.pushed).toBe(2);
    expect(merged.errors).toEqual([]);
    expect(server.content(conflictPath)).toBe('云端的新版本（已合并）');
  });

  it('CR01 冲突后的本地独有稿不被远端更新覆盖，最终可同步到其他设备', async () => {
    const server = new InMemorySyncServer();
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    // A、B 两端同步同一份 BASE
    const sourceA = memSource({ 'doc.md': 'BASE' });
    const engineA = new WorkspaceSyncEngine(sourceA, serverTransport(server, SELF), SELF);
    await engineA.syncNow();
    server.applyOperation({ operationId: 'b1', documentId: 'doc.md', baseRevision: 1, type: 'upsert', payload: { content: 'REMOTE_V2' }, clientTime: 0 }, { deviceId: OTHER });

    // A 本地改成独有稿后同步 → 推送冲突，云端内容入副本
    sourceA.files.set('doc.md', enc.encode('UNIQUE_LOCAL_DRAFT'));
    const r1 = await engineA.syncNow();
    expect(r1.conflicts).toHaveLength(1);
    expect(dec.decode(sourceA.files.get('doc.md')!)).toBe('UNIQUE_LOCAL_DRAFT');

    // B 又上传 REMOTE_V3，A 再次同步
    server.applyOperation({ operationId: 'b2', documentId: 'doc.md', baseRevision: 2, type: 'upsert', payload: { content: 'REMOTE_V3' }, clientTime: 0 }, { deviceId: OTHER });
    const r2 = await engineA.syncNow();
    // 本地独有稿始终保留；新的云端版本入新副本
    expect(dec.decode(sourceA.files.get('doc.md')!)).toBe('UNIQUE_LOCAL_DRAFT');
    expect(dec.decode(sourceA.files.get(r2.conflicts[0].conflictPath)!)).toBe('REMOTE_V3');

    // 云端不再变化后：待上传的本地稿以下一版基线成功推送
    const r3 = await engineA.syncNow();
    expect(r3.pushed).toBe(1);
    expect(r3.conflicts).toHaveLength(0);
    expect(server.content('doc.md')).toBe('UNIQUE_LOCAL_DRAFT');

    // 另一设备能同步到所选内容
    const sourceB = memSource({});
    const engineB = new WorkspaceSyncEngine(sourceB, serverTransport(server, 'device-b'), 'device-b');
    await engineB.syncNow();
    expect(dec.decode(sourceB.files.get('doc.md')!)).toBe('UNIQUE_LOCAL_DRAFT');
  });

  it('CR01 拉取侧冲突同样记录待上传状态，本地稿不被后续远端更新覆盖', async () => {
    const server = new InMemorySyncServer();
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const source = memSource({ 'x.md': '基线' });
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, SELF), SELF);
    await engine.syncNow();

    // 本地未推送的修改 + 远端修改同时存在：拉取侧走「保留双方」
    source.files.set('x.md', enc.encode('本地未推送的稿'));
    server.applyOperation({ operationId: 'o1', documentId: 'x.md', baseRevision: 1, type: 'upsert', payload: { content: '云端版本' }, clientTime: 0 }, { deviceId: OTHER });
    const r1 = await engine.syncNow();
    expect(r1.conflicts).toHaveLength(1);
    expect(dec.decode(source.files.get('x.md')!)).toBe('本地未推送的稿');

    // 远端再更新：本地独有稿仍不被覆盖
    server.applyOperation({ operationId: 'o2', documentId: 'x.md', baseRevision: 2, type: 'upsert', payload: { content: '云端第二版' }, clientTime: 0 }, { deviceId: OTHER });
    await engine.syncNow();
    expect(dec.decode(source.files.get('x.md')!)).toBe('本地未推送的稿');

    // 云端稳定后，本地稿成功上传
    const r3 = await engine.syncNow();
    expect(r3.pushed).toBe(1);
    expect(server.content('x.md')).toBe('本地未推送的稿');
  });

  it('CR05 改名后继续编辑、再改名、删除都能以稳定身份同步', async () => {
    const server = new InMemorySyncServer();
    const enc = new TextEncoder();
    const source = memSource({ 'old.md': 'v1' });
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, SELF), SELF);
    await engine.syncNow(); // old.md → rev1

    // 改名 old.md → new.md
    source.files.delete('old.md');
    source.files.set('new.md', enc.encode('v1'));
    const r1 = await engine.syncNow();
    expect(r1.renamed).toBe(1);
    expect(server.path('old.md')).toBe('new.md');

    // 编辑 new.md 并同步：必须以原 documentId 提交（否则服务器判冲突死循环）
    source.files.set('new.md', enc.encode('v2'));
    const r2 = await engine.syncNow();
    expect(r2.pushed).toBe(1);
    expect(r2.errors).toEqual([]);
    expect(server.revision('old.md')).toBe(3);

    // 再改名 new.md → final.md
    source.files.delete('new.md');
    source.files.set('final.md', enc.encode('v2'));
    const r3 = await engine.syncNow();
    expect(r3.renamed).toBe(1);
    expect(server.path('old.md')).toBe('final.md');

    // 删除 → 墓碑仍以原身份提交
    source.files.delete('final.md');
    const r4 = await engine.syncNow();
    expect(r4.deleted).toBe(1);
    expect(server.isTombstoned('old.md')).toBe(true);

    // 另一台设备（含离线期间的历史变更）能完整重放
    const sourceB = memSource({});
    const engineB = new WorkspaceSyncEngine(sourceB, serverTransport(server, 'device-b'), 'device-b');
    const reportB = await engineB.syncNow();
    expect(reportB.errors).toEqual([]);
    expect(sourceB.files.has('old.md')).toBe(false);
    expect(sourceB.files.has('new.md')).toBe(false);
    expect(sourceB.files.has('final.md')).toBe(false);
  });

  it.each([false, true])('改名后重建旧路径，两篇文档独立同步（迁移旧状态：%s）', async (legacyState) => {
    const server = new InMemorySyncServer();
    const sourceA = memSource({ 'a.md': '原文' });
    const sourceB = memSource();
    const engineA = new WorkspaceSyncEngine(sourceA, serverTransport(server, SELF), SELF);
    const engineB = new WorkspaceSyncEngine(sourceB, serverTransport(server, OTHER), OTHER);
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const read = (source: typeof sourceA, path: string) => dec.decode(source.files.get(path));

    await engineA.syncNow();
    await engineB.syncNow();
    sourceA.files.delete('a.md');
    sourceA.files.set('b.md', enc.encode('原文'));
    expect((await engineA.syncNow()).renamed).toBe(1);

    sourceA.files.set('a.md', enc.encode('新文档'));
    if (legacyState) {
      const state = (await sourceA.readMeta<SyncEngineState>('sync'))!;
      state.files['a.md'] = { hash: state.files['b.md'].hash, revision: 2, localPending: true };
    }
    expect(await engineA.syncNow()).toMatchObject({ pushed: 1, conflicts: [], errors: [] });
    expect(await engineB.syncNow()).toMatchObject({ conflicts: [], errors: [] });
    expect(read(sourceB, 'a.md')).toBe('新文档');
    expect(read(sourceB, 'b.md')).toBe('原文');

    sourceB.files.set('a.md', enc.encode('新文档的编辑'));
    sourceB.files.set('b.md', enc.encode('原文的编辑'));
    expect(await engineB.syncNow()).toMatchObject({ pushed: 2, conflicts: [], errors: [] });
    expect(await engineA.syncNow()).toMatchObject({ conflicts: [], errors: [] });
    expect(read(sourceA, 'a.md')).toBe('新文档的编辑');
    expect(read(sourceA, 'b.md')).toBe('原文的编辑');

    server.compactLog({ keepEntries: 1 });
    const fresh = memSource();
    const freshReport = await new WorkspaceSyncEngine(fresh, serverTransport(server, 'fresh'), 'fresh').syncNow();
    expect(freshReport).toMatchObject({ conflicts: [], errors: [] });
    expect([...fresh.files.keys()].sort()).toEqual(['a.md', 'b.md']);
    expect(read(fresh, 'a.md')).toBe('新文档的编辑');
    expect(read(fresh, 'b.md')).toBe('原文的编辑');
  });

  it('离线设备重放压缩日志，旧身份的墓碑不会阻塞或删除重建文件', async () => {
    const server = new InMemorySyncServer();
    const sourceA = memSource({ 'a.md': '原文' });
    const sourceB = memSource();
    const engineA = new WorkspaceSyncEngine(sourceA, serverTransport(server, SELF), SELF);
    const engineB = new WorkspaceSyncEngine(sourceB, serverTransport(server, OTHER), OTHER);
    const enc = new TextEncoder();

    await engineA.syncNow();
    await engineB.syncNow();
    sourceA.files.set('b.md', sourceA.files.get('a.md')!);
    sourceA.files.delete('a.md');
    await engineA.syncNow();
    sourceA.files.set('a.md', enc.encode('重建文件'));
    await engineA.syncNow();
    sourceA.files.delete('b.md');
    await engineA.syncNow();
    server.compactLog({ keepEntries: 1 });

    expect(await engineB.syncNow()).toMatchObject({ conflicts: [], errors: [] });
    expect([...sourceB.files.entries()]).toEqual([['a.md', enc.encode('重建文件')]]);
    expect(await engineB.syncNow()).toMatchObject({ pushed: 0, deleted: 0, conflicts: [], errors: [] });
  });

  it('旧服务端把重建路径判为冲突时，不会重用已改名文档的版本', async () => {
    const server = new InMemorySyncServer();
    server.applyOperation({ operationId: 'create', documentId: 'a.md', baseRevision: 0,
      type: 'upsert', payload: { content: '原文' }, clientTime: 0 });
    server.applyOperation({ operationId: 'rename', documentId: 'a.md', baseRevision: 1,
      type: 'rename', payload: { toPath: 'b.md' }, clientTime: 0 });
    const source = memSource({ 'a.md': '重建文件' });
    const transport = serverTransport(server, SELF);
    const engine = new WorkspaceSyncEngine(source, {
      ...transport,
      applyOperation: (op) => {
        // 模拟旧服务端忽略 payload.path，只按 documentId 核对基线。
        if (op.type === 'upsert' && op.documentId === 'a.md' && server.path('a.md') === 'b.md') {
          if (op.baseRevision === 0) return Promise.resolve({
            operationId: op.operationId, status: 'conflict', serverRevision: server.revision('a.md'),
          });
          return transport.applyOperation({ ...op, payload: { content: op.payload.content, path: 'b.md' } });
        }
        return transport.applyOperation(op);
      },
    }, SELF);

    const dec = new TextDecoder();
    for (let i = 0; i < 2; i++) {
      const report = await engine.syncNow();
      expect(report.pushed).toBe(0);
      expect(report.errors).toEqual([expect.stringContaining('b.md')]);
      expect(dec.decode(source.files.get('a.md'))).toBe('重建文件');
      expect(dec.decode(source.files.get('b.md'))).toBe('原文');
    }
    expect(server.content('a.md')).toBe('原文');
  });

  it('带有旧路径文件的新设备，首次同步可上传本地文件并拉取已改名的远端原文', async () => {
    const server = new InMemorySyncServer();
    server.applyOperation({ operationId: 'create', documentId: 'a.md', baseRevision: 0,
      type: 'upsert', payload: { content: '原文' }, clientTime: 0 });
    server.applyOperation({ operationId: 'rename', documentId: 'a.md', baseRevision: 1,
      type: 'rename', payload: { toPath: 'b.md' }, clientTime: 0 });
    const source = memSource({ 'a.md': '重建文件' });
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, SELF), SELF);
    const dec = new TextDecoder();

    expect(await engine.syncNow()).toMatchObject({ pushed: 1, pulled: 1, errors: [], conflicts: [] });
    expect(dec.decode(source.files.get('a.md'))).toBe('重建文件');
    expect(dec.decode(source.files.get('b.md'))).toBe('原文');
    expect(await engine.syncNow()).toMatchObject({ pushed: 0, pulled: 0, errors: [] });
  });

  it('待同步的本地编辑跟随远端改名，两边正文都保留', async () => {
    const server = new InMemorySyncServer();
    const sourceA = memSource({ 'a.md': '共同原文' });
    const sourceB = memSource();
    const engineA = new WorkspaceSyncEngine(sourceA, serverTransport(server, SELF), SELF);
    const engineB = new WorkspaceSyncEngine(sourceB, serverTransport(server, OTHER), OTHER);
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    await engineA.syncNow();
    await engineB.syncNow();
    sourceA.files.set('b.md', sourceA.files.get('a.md')!);
    sourceA.files.delete('a.md');
    await engineA.syncNow();
    sourceA.files.set('b.md', enc.encode('远端新稿'));
    await engineA.syncNow();
    sourceB.files.set('a.md', enc.encode('本地新稿'));

    const report = await engineB.syncNow();
    expect(report.renamed).toBe(1);
    expect(report.conflicts).toHaveLength(1);
    expect(sourceB.files.has('a.md')).toBe(false);
    expect(dec.decode(sourceB.files.get('b.md'))).toBe('本地新稿');
    expect(dec.decode(sourceB.files.get(report.conflicts[0].conflictPath))).toBe('远端新稿');
    expect(server.content('a.md')).toBe('远端新稿');
    expect(await engineB.syncNow()).toMatchObject({ pushed: 1, errors: [] });
    expect(server.content('a.md')).toBe('本地新稿');
  });

  it('远端改名目标已有本地文件时，反复同步也不会串改正文', async () => {
    const server = new InMemorySyncServer();
    const sourceA = memSource({ 'a.md': '共同原文' });
    const sourceB = memSource();
    const engineA = new WorkspaceSyncEngine(sourceA, serverTransport(server, SELF), SELF);
    const engineB = new WorkspaceSyncEngine(sourceB, serverTransport(server, OTHER), OTHER);
    const enc = new TextEncoder();

    await engineA.syncNow();
    await engineB.syncNow();
    sourceA.files.set('b.md', sourceA.files.get('a.md')!);
    sourceA.files.delete('a.md');
    await engineA.syncNow();
    const localOriginalEdit = enc.encode('旧文件的本地新稿');
    const localNewFile = enc.encode('本地独立文档');
    sourceB.files.set('a.md', localOriginalEdit);
    sourceB.files.set('b.md', localNewFile);

    for (let i = 0; i < 2; i++) {
      const report = await engineB.syncNow();
      expect(report).toMatchObject({ pushed: 0, renamed: 0, conflicts: [] });
      expect(report.errors).toContainEqual(expect.stringContaining('目标路径已被占用'));
      expect(sourceB.files.get('a.md')).toEqual(localOriginalEdit);
      expect(sourceB.files.get('b.md')).toEqual(localNewFile);
      expect(server.content('a.md')).toBe('共同原文');
    }
  });

  it('拉取 rename 目标被占用：不覆盖本地文件，提示冲突', async () => {
    // 服务器侧唯一约束会先拒绝这类改名（见 sync-scenarios），客户端守卫
    // 针对的是竞态窗口：变更已入日志，本地随后又出现了同路径文件。
    // 这里用直连 transport 构造该变更。
    const enc = new TextEncoder();
    const hash = (s: string) => sha256HexOf(enc.encode(s));
    const source = memSource({ 'a.md': 'a 的内容', 'b.md': 'b 的内容' });
    source.meta.set('sync', {
      cursor: '0',
      files: {
        'a.md': { hash: await hash('a 的内容'), revision: 1 },
        'b.md': { hash: await hash('b 的内容'), revision: 1 },
      },
    });
    const transport = {
      applyOperation: () => Promise.resolve({ operationId: 'x', status: 'applied' as const, revision: 1 }),
      listChanges: () =>
        Promise.resolve({
          cursor: '1',
          hasMore: false,
          changes: [
            {
              documentId: 'a.md',
              revision: 2,
              operationId: null,
              type: 'rename' as const,
              toPath: 'b.md',
              deleted: false,
              deviceId: OTHER,
            },
          ],
        }),
    };
    const engine = new WorkspaceSyncEngine(source, transport, SELF);

    const report = await engine.syncNow();
    expect(report.errors.some((e) => e.includes('b.md'))).toBe(true);
    // 本地 b.md 的内容不被覆盖
    expect(new TextDecoder().decode(source.files.get('b.md')!)).toBe('b 的内容');
    expect(new TextDecoder().decode(source.files.get('a.md')!)).toBe('a 的内容');
  });

  it('推送阶段完成即落盘状态：拉取中断后重试不重推已成功内容', async () => {
    const server = new InMemorySyncServer();
    const source = memSource({ 'a.md': '内容' });
    let failChanges = false;
    const transport = {
      applyOperation: (op: Parameters<InMemorySyncServer['applyOperation']>[0]) =>
        Promise.resolve(server.applyOperation(op, { deviceId: SELF })),
      listChanges: (cursor?: string, limit?: number) => {
        if (failChanges) return Promise.reject(new Error('网络中断'));
        return Promise.resolve(server.listChanges(cursor ?? '0', limit ?? 200));
      },
    };
    const engine = new WorkspaceSyncEngine(source, transport, SELF);

    failChanges = true;
    const first = await engine.syncNow().catch(() => null);
    expect(first).toBeNull(); // 拉取阶段网络中断
    failChanges = false;
    // 推送的状态已持久化：restore 后基线为 1（若未落盘则会以基线 0 重推 → 冲突）
    const state = source.meta.get('sync') as { files: Record<string, { revision: number }> };
    expect(state.files['a.md'].revision).toBe(1);
    expect(server.revision('a.md')).toBe(1);

    failChanges = false;
    const retried = await engine.syncNow();
    expect(retried.pushed).toBe(0);
    expect(retried.conflicts).toHaveLength(0);
    expect(retried.errors).toEqual([]);
  });
});

describe('SYNC-04 附件通道（二进制文档同步）', () => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const pngV1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x0d]);
  const pngV2 = new Uint8Array([9, 9, 0x89, 0x50, 0x0a]);

  it('二进制推送 → 其他设备拉取，字节完全一致', async () => {
    const server = new InMemorySyncServer();
    const { make } = makeAttachmentTransports(server);
    const sourceA = memSource({});
    sourceA.files.set('assets/logo.png', pngV1);
    sourceA.files.set('notes/a.md', enc.encode('纯文本照旧'));
    const engineA = new WorkspaceSyncEngine(sourceA, make(SELF), SELF);

    const r1 = await engineA.syncNow();
    expect(r1.pushed).toBe(2);
    expect(r1.errors).toEqual([]);
    // 服务器端以附件引用登记（字节不在变更日志里明文传输）
    expect(server.content('assets/logo.png')!.startsWith('__attachment__:')).toBe(true);

    const sourceB = memSource({});
    const engineB = new WorkspaceSyncEngine(sourceB, make(OTHER), OTHER);
    const r2 = await engineB.syncNow();
    expect(r2.pulled).toBe(2);
    expect(Array.from(sourceB.files.get('assets/logo.png')!)).toEqual(Array.from(pngV1));

    // B 更新二进制 → A 拉取新版本
    sourceB.files.set('assets/logo.png', pngV2);
    await engineB.syncNow();
    const r3 = await engineA.syncNow();
    expect(r3.pulled).toBe(1);
    expect(Array.from(sourceA.files.get('assets/logo.png')!)).toEqual(Array.from(pngV2));
  });

  it('二进制冲突：云端字节入副本，本地稿保留并可再上传', async () => {
    const server = new InMemorySyncServer();
    const { make } = makeAttachmentTransports(server);
    const sourceA = memSource({});
    sourceA.files.set('assets/logo.png', pngV1);
    const engineA = new WorkspaceSyncEngine(sourceA, make(SELF), SELF);
    await engineA.syncNow(); // rev1

    // 其他设备先拉到 v1 基线，再上传 v2（rev2）
    const sourceB = memSource({});
    sourceB.files.set('assets/logo.png', pngV1);
    const engineB = new WorkspaceSyncEngine(sourceB, make(OTHER), OTHER);
    await engineB.syncNow();
    sourceB.files.set('assets/logo.png', pngV2);
    await engineB.syncNow();

    // A 本地改二进制后同步 → 推送冲突：云端 v2 入副本，本地保留
    const localDraft = new Uint8Array([0xaa, 0xbb, 0xcc]);
    sourceA.files.set('assets/logo.png', localDraft);
    const r1 = await engineA.syncNow();
    expect(r1.conflicts).toHaveLength(1);
    expect(Array.from(sourceA.files.get('assets/logo.png')!)).toEqual(Array.from(localDraft));
    expect(Array.from(sourceA.files.get(r1.conflicts[0].conflictPath)!)).toEqual(Array.from(pngV2));

    // 云端稳定后：本地稿（二进制）成功上传
    const r2 = await engineA.syncNow();
    expect(r2.pushed).toBe(1);
    expect(parseAttachmentRef(server.content('assets/logo.png')!)).toBe(await sha256HexOf(localDraft));
  });

  it('传输不支持附件通道：二进制跳过并给出可读错误', async () => {
    const server = new InMemorySyncServer();
    const source = memSource({});
    source.files.set('assets/logo.png', pngV1);
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, SELF), SELF);
    const report = await engine.syncNow();
    expect(report.pushed).toBe(0);
    expect(report.errors[0]).toContain('不支持附件通道');
  });
});

describe('第四轮修复回归（墓碑复活 / 附件校验）', () => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  it('远端删除 + 本地待上传稿：以墓碑版本为基线复活上传，不再永久卡死', async () => {
    const server = new InMemorySyncServer();
    const sourceA = memSource({ 'doc.md': 'BASE' });
    const engineA = new WorkspaceSyncEngine(sourceA, serverTransport(server, SELF), SELF);
    await engineA.syncNow(); // rev1

    // B 上传 v2 → A 本地改稿同步产生冲突（localPending 基线=云端 v2）
    server.applyOperation({ operationId: 'b1', documentId: 'doc.md', baseRevision: 1, type: 'upsert', payload: { content: 'REMOTE_V2' }, clientTime: 0 }, { deviceId: OTHER });
    sourceA.files.set('doc.md', enc.encode('UNIQUE_LOCAL'));
    const r1 = await engineA.syncNow();
    expect(r1.conflicts).toHaveLength(1);

    // 其他设备删除（rev3 墓碑）
    server.applyOperation({ operationId: 'b2', documentId: 'doc.md', baseRevision: 2, type: 'delete', payload: {}, clientTime: 0 }, { deviceId: OTHER });

    // A 再同步：冲突→取回 null→旧实现只报错且永久循环；新实现以墓碑版本为基线
    const r2 = await engineA.syncNow();
    expect(r2.errors.some((e) => e.includes('云端已删除'))).toBe(true);
    expect(dec.decode(sourceA.files.get('doc.md')!)).toBe('UNIQUE_LOCAL'); // 本地稿保留

    // 下一轮：以墓碑版本为基线重推成功（复活），其他设备可同步到
    const r3 = await engineA.syncNow();
    expect(r3.pushed).toBe(1);
    expect(r3.errors).toEqual([]);
    expect(server.content('doc.md')).toBe('UNIQUE_LOCAL');
    expect(server.isTombstoned('doc.md')).toBe(false);

    const sourceB = memSource({});
    const engineB = new WorkspaceSyncEngine(sourceB, serverTransport(server, 'device-b'), 'device-b');
    await engineB.syncNow();
    expect(dec.decode(sourceB.files.get('doc.md')!)).toBe('UNIQUE_LOCAL');
  });

  it('本地删后重建同路径文件：同样经墓碑复活路径成功推送', async () => {
    const server = new InMemorySyncServer();
    const source = memSource({ 'x.md': 'v1' });
    const engine = new WorkspaceSyncEngine(source, serverTransport(server, SELF), SELF);
    await engine.syncNow();
    source.files.delete('x.md');
    await engine.syncNow(); // 推送墓碑 rev2
    expect(server.isTombstoned('x.md')).toBe(true);

    // 重建同路径 → baseRevision 0 vs 服务器 rev2 → 冲突 → 墓碑分支 → 复活
    source.files.set('x.md', enc.encode('重建'));
    const r1 = await engine.syncNow();
    expect(r1.errors.some((e) => e.includes('云端已删除'))).toBe(true);
    const r2 = await engine.syncNow();
    expect(r2.pushed).toBe(1);
    expect(server.content('x.md')).toBe('重建');
  });

  it('附件下载哈希不符：不落盘、不推进基线', async () => {
    const server = new InMemorySyncServer();
    const { make } = makeAttachmentTransports(server);
    // 注意必须用非 UTF-8 字节（0x89/0xff），合法 UTF-8 会走文本通道
    const goodBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0x0d]);
    const sourceA = memSource({});
    sourceA.files.set('assets/a.png', goodBytes);
    const engineA = new WorkspaceSyncEngine(sourceA, make(SELF), SELF);
    await engineA.syncNow();

    // B 的下载通道返回损坏字节（模拟代理截断/存储损坏）
    const tampered = {
      ...make(OTHER),
      downloadAttachment: async () => new Uint8Array([9, 9, 9]),
    };
    const sourceB = memSource({});
    const engineB = new WorkspaceSyncEngine(sourceB, tampered, OTHER);
    const report = await engineB.syncNow();
    expect(report.errors.some((e) => e.includes('附件校验失败'))).toBe(true);
    expect(sourceB.files.has('assets/a.png')).toBe(false); // 坏字节未落盘

    // 正常通道仍可拉取
    const sourceC = memSource({});
    const engineC = new WorkspaceSyncEngine(sourceC, make('device-c'), 'device-c');
    await engineC.syncNow();
    expect(Array.from(sourceC.files.get('assets/a.png')!)).toEqual(Array.from(goodBytes));
  });
});

describe('第四轮：待上传稿改名保留文档身份', () => {
  it('冲突待上传稿被改名：以原身份走 rename+upsert，其他设备正确跟随', async () => {
    const server = new InMemorySyncServer();
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const sourceA = memSource({ 'a.md': 'v1' });
    const engineA = new WorkspaceSyncEngine(sourceA, serverTransport(server, SELF), SELF);
    await engineA.syncNow(); // a.md rev1

    const sourceB = memSource({ 'a.md': 'v1' });
    const engineB = new WorkspaceSyncEngine(sourceB, serverTransport(server, OTHER), OTHER);
    await engineB.syncNow(); // B 拉到 v1

    // B 上传 v2（rev2）；A 本地改稿后同步 → 推送冲突，进入 localPending 状态
    sourceB.files.set('a.md', enc.encode('v2'));
    await engineB.syncNow();
    sourceA.files.set('a.md', enc.encode('A 的待上传稿'));
    const r0 = await engineA.syncNow();
    expect(r0.conflicts).toHaveLength(1);

    // A 把待上传稿改名 a.md → b.md 后同步
    sourceA.files.delete('a.md');
    sourceA.files.set('b.md', enc.encode('A 的待上传稿'));
    const r1 = await engineA.syncNow();
    expect(r1.renamed).toBe(1);
    expect(r1.pushed).toBe(1);
    expect(r1.errors).toEqual([]);
    // 身份保持：documentId 仍是 a.md，当前路径 b.md，内容是待上传稿
    expect(server.path('a.md')).toBe('b.md');
    expect(server.content('a.md')).toBe('A 的待上传稿');
    expect(server.isTombstoned('a.md')).toBe(false);

    // B 同步：跟随改名并拿到 A 的稿，不产生冲突分叉
    const r2 = await engineB.syncNow();
    expect(r2.errors).toEqual([]);
    expect(sourceB.files.has('a.md')).toBe(false);
    expect(dec.decode(sourceB.files.get('b.md')!)).toBe('A 的待上传稿');
  });

  it('无冲突的普通编辑+改名仍走删除+新建（无法与删旧建新区分时的安全语义）', async () => {
    const server = new InMemorySyncServer();
    const sourceA = memSource({ 'a.md': 'v1' });
    const engineA = new WorkspaceSyncEngine(sourceA, serverTransport(server, SELF), SELF);
    await engineA.syncNow();
    // 未同步过的修改 + 改名：无法与「删 a 建 b」区分，保持保守语义
    sourceA.files.delete('a.md');
    sourceA.files.set('b.md', new TextEncoder().encode('新内容'));
    const r = await engineA.syncNow();
    expect(r.deleted).toBe(1);
    expect(r.pushed).toBe(1);
    expect(server.isTombstoned('a.md')).toBe(true);
  });
});
