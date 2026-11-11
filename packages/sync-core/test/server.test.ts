import { describe, expect, it } from 'vitest';
import { InMemorySyncServer, type SyncOperation } from '../src/index.js';

let sequence = 0;
const op = (documentId: string, extra: Partial<SyncOperation> = {}): SyncOperation => ({
  operationId: `server-test-${++sequence}`, documentId, baseRevision: 0,
  type: 'upsert', payload: { content: documentId }, clientTime: 0, ...extra,
});

describe('服务端路径与附件有效性', () => {
  it('已删除的路径可以作为其他文档改名目标，旧墓碑仍保留', () => {
    const server = new InMemorySyncServer();
    server.applyOperation(op('old.md'));
    server.applyOperation(op('gone.md'));
    server.applyOperation(op('gone.md', { baseRevision: 1, type: 'delete', payload: {} }));
    expect(server.applyOperation(op('old.md', { baseRevision: 1, type: 'rename', payload: { toPath: 'gone.md' } })))
      .toMatchObject({ status: 'applied', revision: 2 });
    expect(server.path('old.md')).toBe('gone.md');
    expect(server.isTombstoned('gone.md')).toBe(true);
    server.compactLog({ keepEntries: 1 });
    expect(server.listChanges().changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ documentId: 'old.md', path: 'gone.md', deleted: false }),
      expect.objectContaining({ documentId: 'gone.md', deleted: true }),
    ]));
  });

  it('不存在或已删除的文档不能改名，避免产生没有正文的日志', () => {
    const server = new InMemorySyncServer();
    expect(server.applyOperation(op('never.md', { type: 'rename', payload: { toPath: 'ghost.md' } })).status).toBe('rejected');
    expect(server.listChanges().changes).toEqual([]);
    server.applyOperation(op('gone.md'));
    server.applyOperation(op('gone.md', { baseRevision: 1, type: 'delete', payload: {} }));
    expect(server.applyOperation(op('gone.md', { baseRevision: 2, type: 'rename', payload: { toPath: 'ghost.md' } })).status).toBe('rejected');
    expect(server.listChanges().changes).toHaveLength(2);
  });

  it('附件哈希格式不合法时拒绝写入，避免不可下载日志阻塞客户端', () => {
    const server = new InMemorySyncServer();
    expect(server.applyOperation(op('a.bin', { payload: { attachmentHash: '../missing' } })).status).toBe('rejected');
    expect(server.listChanges().changes).toEqual([]);
  });
});
