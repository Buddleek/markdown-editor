import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AttachmentBlobStore } from '../src/backends.js';
import { SyncStore } from '../src/store.js';

const hashOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const reference = (hash: string, id = hash) => ({
  operationId: `ref-${id}`, documentId: `${id}.bin`, baseRevision: 0,
  type: 'upsert' as const, payload: { attachmentHash: hash }, clientTime: 0,
});

function memoryBlobs() {
  const bytes = new Map<string, Uint8Array>();
  const blobs: AttachmentBlobStore = {
    put: async (hash, data) => { bytes.set(hash, data); },
    get: async (hash) => {
      if (!bytes.has(hash)) throw new Error('missing');
      return bytes.get(hash)!;
    },
    delete: async (hash) => { bytes.delete(hash); },
  };
  return { bytes, blobs };
}

function pause() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

describe('附件 GC 与上传并发', () => {
  it('删除前逐项重查引用，保留上一项异步删除期间刚被引用的附件', async () => {
    const { bytes, blobs } = memoryBlobs();
    const store = new SyncStore('unused', { blobs });
    const first = 'a'.repeat(64);
    const second = 'b'.repeat(64);
    for (const hash of [first, second]) {
      bytes.set(hash, new Uint8Array([1]));
      store.attachments.set(hash, { size: 1, committedAt: 0 });
    }
    const started = pause();
    const blocked = pause();
    blobs.delete = async (hash) => {
      if (hash === first) { started.release(); await blocked.promise; }
      bytes.delete(hash);
    };
    const collecting = store.gcAttachments({ graceMs: 0 });
    await started.promise;
    expect(store.applyOperation(reference(first)).status).toBe('rejected');
    expect(store.applyOperation(reference(second)).status).toBe('applied');
    blocked.release();
    expect((await collecting).deleted).toEqual([first]);
    expect(store.hasAttachment(second)).toBe(true);
    expect(bytes.has(second)).toBe(true);
  });

  it('删除失败恢复索引，下轮能够重试而不会遗失回收记录', async () => {
    const { bytes, blobs } = memoryBlobs();
    const hash = 'c'.repeat(64);
    bytes.set(hash, new Uint8Array([1]));
    const store = new SyncStore('unused', { blobs });
    store.attachments.set(hash, { size: 1, committedAt: 0 });
    const remove = blobs.delete;
    blobs.delete = async () => { throw new Error('存储暂时离线'); };
    expect(await store.gcAttachments({ graceMs: 0 })).toMatchObject({
      deleted: [], kept: 1, errors: [{ hash, message: '存储暂时离线' }],
    });
    expect(store.hasAttachment(hash)).toBe(true);
    blobs.delete = remove;
    expect((await store.gcAttachments({ graceMs: 0 })).deleted).toEqual([hash]);
    expect(store.hasAttachment(hash)).toBe(false);
  });

  it('GC 删除期间重新上传同一哈希，完成后的 blob 与索引均保留', async () => {
    const { bytes, blobs } = memoryBlobs();
    const content = Buffer.from('重新上传的附件');
    const hash = hashOf(content);
    const store = new SyncStore('unused', { blobs });
    bytes.set(hash, content);
    store.attachments.set(hash, { size: content.length, committedAt: 0 });
    const started = pause();
    const blocked = pause();
    blobs.delete = async (key) => {
      started.release();
      await blocked.promise;
      bytes.delete(key);
    };
    const collecting = store.gcAttachments({ graceMs: 0 });
    await started.promise;
    store.beginAttachment('retry-upload', hash, content.length);
    store.stageChunk('retry-upload', content);
    const completing = store.completeAttachment('retry-upload');
    blocked.release();
    await collecting;
    await completing;
    expect(store.hasAttachment(hash)).toBe(true);
    expect(await store.readAttachment(hash)).toEqual(content);
    expect(store.applyOperation(reference(hash)).status).toBe('applied');
  });

  it('缺失附件操作可在上传完成后原样重试；旧操作重试仍保持幂等', async () => {
    const { blobs } = memoryBlobs();
    const store = new SyncStore('unused', { blobs });
    const content = Buffer.from('附件正文');
    const hash = hashOf(content);
    const operation = reference(hash);
    expect(store.applyOperation(operation).status).toBe('rejected');
    expect(store.server.listChanges().changes).toEqual([]);
    store.beginAttachment('upload', hash, content.length);
    store.stageChunk('upload', content);
    await store.completeAttachment('upload');
    expect(store.applyOperation(operation).status).toBe('applied');
    store.server.applyOperation({ ...operation, operationId: 'delete', baseRevision: 1, type: 'delete', payload: {} });
    store.server.compactLog({ keepEntries: 1 });
    await store.gcAttachments({ graceMs: 0 });
    expect(store.hasAttachment(hash)).toBe(false);
    expect(store.applyOperation(operation)).toMatchObject({ status: 'duplicate', revision: 1 });
  });
});
