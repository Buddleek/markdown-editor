import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FileAttachmentStore } from '../src/backends.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});

describe('本地附件文件提交', () => {
  it('重复上传写到一半失败时保留原附件，并清理临时文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sync-blob-atomic-'));
    try {
      const store = new FileAttachmentStore(dir);
      const hash = 'a'.repeat(64);
      const content = Buffer.from('已被文档引用的完整附件');
      await store.put(hash, content);
      const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      vi.mocked(writeFile).mockImplementationOnce(async (path) => {
        await actual.writeFile(path, '写到一半');
        throw new Error('磁盘写入失败');
      });
      await expect(store.put(hash, content)).rejects.toThrow('磁盘写入失败');
      expect(await readFile(join(store.dir, hash))).toEqual(content);
      expect(await readdir(store.dir)).toEqual([hash]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
