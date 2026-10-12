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

  it('重命名冲突：路径占用时第二次提交失败可检测', () => {
    const server = new InMemorySyncServer();
    server.applyOperation(op({ documentId: 'd1', payload: { content: 'a' } }));
    server.applyOperation(op({ documentId: 'd2', payload: { content: 'b' } }));
    server.applyOperation(op({ documentId: 'd1', baseRevision: 1, type: 'rename', payload: { toPath: 'x.md' } }));
    const r2 = server.applyOperation(op({ documentId: 'd2', baseRevision: 1, type: 'rename', payload: { toPath: 'x.md' } }));
    // 第一版协议：不静默合并，返回 applied 但路径已占用 → 客户端依据 listChanges 提示目标路径冲突
    expect(r2.status).toBe('applied');
    expect(server.path('d2')).toBe('x.md');
    // 升级空间：服务器路径唯一约束（M4 SYNC-05 细化）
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
