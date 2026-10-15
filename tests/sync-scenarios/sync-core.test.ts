import { describe, expect, it } from 'vitest';
import {
  InMemorySyncServer,
  OperationQueue,
  requiresConflictCopy,
  type SyncOperation,
} from '@md/sync-core';

let seq = 0;
function op(partial: Partial<SyncOperation> & { documentId: string }): SyncOperation {
  return {
    operationId: `op-${++seq}`,
    baseRevision: 0,
    type: 'upsert',
    payload: { content: '' },
    clientTime: Date.now(),
    ...partial,
  };
}

describe('InMemorySyncServer 版本协议（SYNC-02）', () => {
  it('正常提交：版本递增并可按游标拉取', () => {
    const server = new InMemorySyncServer();
    const r1 = server.applyOperation(op({ documentId: 'd1', payload: { content: 'v1' } }));
    expect(r1.status).toBe('applied');
    expect(r1.revision).toBe(1);
    const r2 = server.applyOperation(op({ documentId: 'd1', baseRevision: 1, payload: { content: 'v2' } }));
    expect(r2.revision).toBe(2);

    const page = server.listChanges('0');
    expect(page.changes).toHaveLength(2);
    expect(page.hasMore).toBe(false);
    const page2 = server.listChanges(page.cursor);
    expect(page2.changes).toHaveLength(0);
  });

  it('baseRevision 不匹配 → conflict（不接受最后时间戳覆盖）', () => {
    const server = new InMemorySyncServer();
    server.applyOperation(op({ documentId: 'd1', payload: { content: 'v1' } }));
    const stale = server.applyOperation(
      op({ documentId: 'd1', baseRevision: 0, payload: { content: '过期的旧内容', clientTime: 9999999 } }),
    );
    expect(stale.status).toBe('conflict');
    expect(stale.serverRevision).toBe(1);
    expect(server.content('d1')).toBe('v1'); // 旧内容不得覆盖
    expect(requiresConflictCopy(stale)).toBe(true);
  });

  it('同一 operationId 重试幂等：不产生新版本、不重复入日志', () => {
    const server = new InMemorySyncServer();
    const base = op({ documentId: 'd1', payload: { content: '唯一内容' } });
    const first = server.applyOperation(base);
    const retry = server.applyOperation({ ...base });
    expect(first.status).toBe('applied');
    expect(retry.status).toBe('duplicate');
    expect(retry.revision).toBe(first.revision);
    expect(server.listChanges('0').changes).toHaveLength(1);
  });

  it('删除产生墓碑：删除后修改冲突、内容不可读', () => {
    const server = new InMemorySyncServer();
    server.applyOperation(op({ documentId: 'd1', payload: { content: 'v1' } }));
    const del = server.applyOperation(op({ documentId: 'd1', baseRevision: 1, type: 'delete', payload: {} }));
    expect(del.status).toBe('applied');
    expect(server.isTombstoned('d1')).toBe(true);
    expect(server.content('d1')).toBeUndefined();

    // 陈旧客户端基于删除前版本修改 → 冲突
    const staleEdit = server.applyOperation(op({ documentId: 'd1', baseRevision: 1, payload: { content: '陈旧修改' } }));
    expect(staleEdit.status).toBe('conflict');
  });

  it('删除与修改竞态：双方内容都可取回（冲突保留）', () => {
    const server = new InMemorySyncServer();
    server.applyOperation(op({ documentId: 'd1', payload: { content: '共同基线' } }));
    // 设备 A 基于版本 1 删除；设备 B 也基于版本 1 修改
    const del = server.applyOperation(op({ documentId: 'd1', baseRevision: 1, type: 'delete', payload: {} }));
    const edit = server.applyOperation(op({ documentId: 'd1', baseRevision: 1, payload: { content: 'B 的新内容' } }));
    expect(del.status).toBe('applied');
    expect(edit.status).toBe('conflict');
    // B 的内容保留在其本地冲突副本中；服务器日志可追溯 A 的删除
    const changes = server.listChanges('0').changes;
    expect(changes.some((c) => c.deleted)).toBe(true);
  });

  it('重命名冲突：目标路径被其他文档占用时拒绝（路径唯一约束）', () => {
    const server = new InMemorySyncServer();
    server.applyOperation(op({ documentId: 'd1', payload: { content: 'a' } }));
    server.applyOperation(op({ documentId: 'd2', payload: { content: 'b' } }));
    server.applyOperation(op({ documentId: 'd1', baseRevision: 1, type: 'rename', payload: { toPath: 'x.md' } }));
    const r2 = server.applyOperation(op({ documentId: 'd2', baseRevision: 1, type: 'rename', payload: { toPath: 'x.md' } }));
    // 路径唯一约束（M4 SYNC-05）：放行会让两台设备拉取时互相覆盖同名文件
    expect(r2.status).toBe('rejected');
    expect(r2.reason).toContain('目标路径已被占用');
    expect(server.path('d2')).toBeUndefined(); // d2 未经改名，documentId 仍是初始路径
  });
});

describe('OperationQueue 客户端队列', () => {
  it('operationId 去重；状态推进；synced 后出队', () => {
    const queue = new OperationQueue();
    const base = op({ documentId: 'd1', payload: { content: 'x' } });
    queue.enqueue(base);
    queue.enqueue({ ...base }); // 重试按钮重复点击
    expect(queue.pending).toHaveLength(1);

    queue.markSyncing(base.operationId);
    queue.markDone(base.operationId, 'synced');
    expect(queue.pending).toHaveLength(0);
    expect(queue.size).toBe(0);
  });

  it('conflict/failed 保留在队列中等待处理', () => {
    const queue = new OperationQueue();
    const a = op({ documentId: 'd1' });
    const b = op({ documentId: 'd2' });
    queue.enqueue(a);
    queue.enqueue(b);
    queue.markSyncing(a.operationId);
    queue.markDone(a.operationId, 'conflict');
    queue.markSyncing(b.operationId);
    queue.markDone(b.operationId, 'failed');
    expect(queue.pending).toHaveLength(1); // failed 可重试；conflict 由上层生成副本后重新入队
    expect(queue.size).toBe(2);
  });
});

describe('upsert 路径占用检查（第四轮）', () => {
  it('其他文档经改名占用的路径不能再被新 upsert 使用（防双文档同路径）', () => {
    const server = new InMemorySyncServer();
    server.applyOperation(op({ documentId: 'a.md', payload: { content: 'a' } }));
    server.applyOperation(op({ documentId: 'b.md', payload: { content: 'b' } }));
    server.applyOperation(op({ documentId: 'a.md', baseRevision: 1, type: 'rename', payload: { toPath: 'c.md' } }));
    // a.md 现在占据 c.md；新文档以 c.md 为身份 upsert → 拒绝
    const r = server.applyOperation(op({ documentId: 'c.md', payload: { content: 'new' } }));
    expect(r.status).toBe('rejected');
    expect(r.reason).toContain('目标路径已被占用');
    // 墓碑文档不占用路径：删除 b.md（rev2）后以墓碑版本为基线重建同身份
    server.applyOperation(op({ documentId: 'b.md', baseRevision: 1, type: 'delete', payload: {} }));
    const r2 = server.applyOperation(op({ documentId: 'b.md', baseRevision: 2, payload: { content: 'rebuilt' } }));
    expect(r2.status).toBe('applied');
  });
});


describe('P3：变更日志压缩（合成快照 + 游标夹取）', () => {
  it('路径穿越和私有路径不能进入共享变更日志', () => {
    const server = new InMemorySyncServer();
    for (const documentId of ['../escape.md', 'C:/escape.md', '.md-editor/workspace-id', 'folder\\escape.md']) {
      expect(server.applyOperation(op({ documentId })).status).toBe('rejected');
      expect(server.revision(documentId)).toBe(0);
    }
    server.applyOperation(op({ documentId: 'safe.md', payload: { content: '安全正文' } }));
    expect(server.applyOperation(op({ documentId: 'safe.md', baseRevision: 1, type: 'rename',
      payload: { toPath: '../escape.md' } })).status).toBe('rejected');
    expect(server.path('safe.md')).toBeUndefined();
  });
  it('压缩后旧游标均完整重放快照，新游标继续增量拉取', () => {
    const server = new InMemorySyncServer();
    server.applyOperation(op({ documentId: 'd1', payload: { content: 'v1' } }));
    server.applyOperation(op({ documentId: 'd2', payload: { content: 'v1' } }));
    // 新客户端在压缩前已同步到头部
    const before = server.listChanges('0', 100);
    expect(before.hasMore).toBe(false);
    const compaction = server.compactLog({ keepEntries: 1 });
    expect(compaction.trimmed).toBe(2);
    expect(compaction.snapshotEntries).toBe(2); // 两个存活文档
    expect(server.logLength()).toBe(2);

    // 旧头部与落后游标都必须完整获得快照，不能跳过其中的文档。
    const head = server.listChanges(before.cursor, 100);
    expect(head.changes.map((c) => c.documentId)).toEqual(['d1', 'd2']);
    server.applyOperation(op({ documentId: 'd3', payload: { content: 'v1' } }));
    const head2 = server.listChanges(head.cursor, 100);
    expect(head2.changes.map((c) => c.documentId)).toEqual(['d3']);

    // 落后游标（0，小于 logOffset）夹取到窗口起点：拿到合成快照
    const clamped = server.listChanges('0', 100);
    const snapshotChanges = clamped.changes.filter((c) => c.operationId === null);
    expect(snapshotChanges.length).toBe(2); // d1 d2 合成快照（d3 是真实操作非快照）
    expect(clamped.cursor).toBe(String(server.logLength() + compaction.trimmed));
  });

  it('快照覆盖墓碑与附件引用；序列化往返保留 logOffset', () => {
    const server = new InMemorySyncServer();
    server.applyOperation(op({ documentId: 'a.md', payload: { content: '文本' } }));
    server.applyOperation(op({ documentId: 'bin.png', payload: { attachmentHash: 'a'.repeat(64) } }));
    server.applyOperation(op({ documentId: 'dead.md', payload: { content: 'x' } }));
    server.applyOperation(op({ documentId: 'dead.md', baseRevision: 1, type: 'delete', payload: {} }));
    const { trimmed, snapshotEntries } = server.compactLog({ keepEntries: 1 });
    expect(trimmed).toBe(4);
    expect(snapshotEntries).toBe(3); // a.md + bin.png 存活 + dead.md 墓碑
    const page = server.listChanges('0', 100);
    const byId = new Map(page.changes.map((c) => [c.documentId, c]));
    expect(byId.get('dead.md')?.deleted).toBe(true); // 墓碑也在快照里，慢客户端能补删除
    expect(byId.get('bin.png')?.attachmentHash).toBe('a'.repeat(64)); // 附件引用进快照
    expect(byId.get('a.md')?.content).toBe('文本');

    const restored = new InMemorySyncServer();
    restored.restoreSnapshot(server.serialize());
    expect(restored.listChanges('0', 100).cursor).toBe(page.cursor); // logOffset 往返一致
  });
});
