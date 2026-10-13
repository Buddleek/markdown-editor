// @vitest-environment node
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import {
  FileSystemAccessStorage,
  OpfsMetadata,
  type DirectoryHandle,
} from '../src/fsa.js';

// ---------- 最小文件系统 mock（结构化节点，行为对齐 File System Access API） ----------

interface MockFsNode {
  kind: 'file' | 'directory';
  bytes?: Uint8Array;
  lastModified?: number;
  children?: Map<string, MockFsNode>;
}

function mockRoot() {
  const tree: MockFsNode = { kind: 'directory', children: new Map() };
  let clock = 1_000;

  function fileHandle(node: MockFsNode, name: string) {
    return {
      kind: 'file' as const,
      name,
      getFile: async () => ({
        name,
        size: node.bytes?.byteLength ?? 0,
        lastModified: node.lastModified ?? clock,
        text: async () => new TextDecoder().decode(node.bytes ?? new Uint8Array()),
        arrayBuffer: async () => (node.bytes ?? new Uint8Array()).slice().buffer,
      }),
      createWritable: async () => {
        const chunks: Uint8Array[] = [];
        return {
          write: async (data: Uint8Array) => {
            chunks.push(data);
          },
          close: async () => {
            node.bytes = chunks[0] ?? new Uint8Array();
            node.lastModified = ++clock;
          },
        };
      },
    };
  }

  const makeDirHandle = (node: MockFsNode, name = "root"): DirectoryHandle =>
    ({
      kind: 'directory',
      name,
      async getDirectoryHandle(seg: string, options?: { create?: boolean }) {
        const child = node.children?.get(seg);
        if (child) {
          if (child.kind !== 'directory') throw new Error('TypeMismatchError');
          return makeDirHandle(child, seg);
        }
        if (!options?.create) throw new Error('NotFoundError');
        const created: MockFsNode = { kind: 'directory', children: new Map() };
        node.children!.set(seg, created);
        return makeDirHandle(created, seg);
      },
      async getFileHandle(name: string, options?: { create?: boolean }) {
        const child = node.children?.get(name);
        if (child) {
          if (child.kind !== 'file') throw new Error('TypeMismatchError');
          return fileHandle(child, name);
        }
        if (!options?.create) throw new Error('NotFoundError');
        const created: MockFsNode = { kind: 'file' };
        node.children!.set(name, created);
        return fileHandle(created, name);
      },
      async removeEntry(name: string, options?: { recursive?: boolean }) {
        const child = node.children?.get(name);
        if (!child) throw new Error('NotFoundError');
        if (child.kind === 'directory' && (child.children?.size ?? 0) > 0 && !options?.recursive) {
          throw new Error('InvalidModificationError');
        }
        node.children!.delete(name);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      values: async function* () {
        for (const [name, child] of node.children!) {
          yield child.kind === 'directory'
            ? makeDirHandle(child, name)
            : (fileHandle(child, name) as unknown as FileSystemHandle);
        }
      },
    }) as unknown as DirectoryHandle;

  return { root: makeDirHandle(tree), tree };
}

describe('FileSystemAccessStorage（可授权目录，计划书 1.3/5.4）', () => {
  it('写入 → 列出 → 读取往返（含子目录自动创建）', async () => {
    const { root } = mockRoot();
    const storage = new FileSystemAccessStorage(root);
    const bytes = new TextEncoder().encode('# 本地目录文档');
    await storage.write('notes/计划.md', bytes);
    const stats = await storage.list();
    expect(stats.map((s) => s.path).sort()).toEqual(['notes', 'notes/计划.md']);
    expect(new TextDecoder().decode(await storage.read('notes/计划.md'))).toBe('# 本地目录文档');
  });

  it('外部修改检测：expectedMtimeMs 不匹配抛 ExternalChangeError', async () => {
    const { root } = mockRoot();
    const storage = new FileSystemAccessStorage(root);
    const first = await storage.write('a.md', new TextEncoder().encode('v1'));
    // 模拟外部程序修改（mtime 推进）
    await storage.write('a.md', new TextEncoder().encode('外部修改'));
    await expect(
      storage.write('a.md', new TextEncoder().encode('本地'), { expectedMtimeMs: first.mtimeMs - 5 }),
    ).rejects.toThrow('外部修改');
  });

  it('rename 跨目录移动（读-写-删，先写后删不丢数据）', async () => {
    const { root } = mockRoot();
    const storage = new FileSystemAccessStorage(root);
    await storage.write('notes/a.md', new TextEncoder().encode('内容'));
    await storage.rename('notes/a.md', 'docs/b.md');
    expect(new TextDecoder().decode(await storage.read('docs/b.md'))).toBe('内容');
    await expect(storage.read('notes/a.md')).rejects.toThrow();
  });

  it('remove：文件与递归目录', async () => {
    const { root } = mockRoot();
    const storage = new FileSystemAccessStorage(root);
    await storage.write('assets/x.png', new Uint8Array([1]));
    await storage.write('notes/sub/a.md', new TextEncoder().encode('x'));
    await storage.remove('assets/x.png');
    await storage.remove('notes', { recursive: true });
    // notes 连同子目录整体删除，仅剩 assets 目录
    expect((await storage.list()).map((s) => s.path)).toEqual(['assets']);
  });
});

describe('OpfsMetadata（OPFS 私有 KV，注入根句柄测试）', () => {
  it('set → get → delete → keys（跨实例恢复）', async () => {
    const { root } = mockRoot();
    const meta1 = new OpfsMetadata(Promise.resolve(root));
    await meta1.set('recent', ['a.md']);
    await meta1.set('trash', [{ id: 't1' }]);

    // 模拟重开：新实例从同一根读取
    const meta2 = new OpfsMetadata(Promise.resolve(root));
    expect(await meta2.get<string[]>('recent')).toEqual(['a.md']);
    expect((await meta2.keys('tr')).length).toBe(1);
    await meta2.delete('recent');
    expect(await meta2.get('recent')).toBeUndefined();
  });
});
