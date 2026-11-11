// @vitest-environment node
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceService } from '@md/workspace-core';
import {
  ensureWorkspaceId,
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
        if (!options?.create) throw new DOMException('不存在', 'NotFoundError');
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
        if (!options?.create) throw new DOMException('不存在', 'NotFoundError');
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
  it('旧版本保存不能重建删除的文件，也不吞掉读取权限错误', async () => {
    const { root } = mockRoot();
    const storage = new FileSystemAccessStorage(root);
    const first = await storage.write('a.md', new Uint8Array([1]));
    await storage.remove('a.md');
    await expect(storage.write('a.md', new Uint8Array([2]), { expectedMtimeMs: first.mtimeMs })).rejects.toThrow();
    expect(await storage.list()).toEqual([]);
    const handle = root.getFileHandle.bind(root);
    root.getFileHandle = async (name, options) => {
      if (!options?.create) throw new Error('权限不足');
      return handle(name, options);
    };
    await expect(storage.write('a.md', new Uint8Array([2]), { expectedMtimeMs: first.mtimeMs })).rejects.toThrow('权限不足');
    expect(await storage.list()).toEqual([]);
  });

  it('写入 → 列出 → 读取往返（含子目录自动创建）', async () => {
    const { root } = mockRoot();
    const storage = new FileSystemAccessStorage(root);
    const bytes = new TextEncoder().encode('# 本地目录文档');
    await storage.write('notes/计划.md', bytes);
    const stats = await storage.list();
    expect(stats.map((s) => s.path).sort()).toEqual(['notes', 'notes/计划.md']);
    expect(new TextDecoder().decode(await storage.read('notes/计划.md'))).toBe('# 本地目录文档');
  });


  it('P3：超过上限时 list() 截断置位，listAll() 返回全量', async () => {
    const { root } = mockRoot();
    const storage = new FileSystemAccessStorage(root);
    const total = FileSystemAccessStorage.MAX_ENTRIES + 5;
    for (let i = 0; i < total; i++) {
      await storage.write(`bulk-${String(i).padStart(4, '0')}.md`, new TextEncoder().encode('x'));
    }
    const capped = await storage.list();
    expect(storage.isListTruncated()).toBe(true);
    expect(capped.filter((s2) => s2.kind === 'file').length).toBeLessThan(total);
    const all = await storage.listAll();
    expect(storage.isListTruncated()).toBe(false);
    expect(all.filter((s2) => s2.kind === 'file').length).toBe(total);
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
  it('元数据往返保留原型同名键，包括嵌套状态与二进制值', async () => {
    const { root } = mockRoot();
    const meta = new OpfsMetadata('ws-prototype-keys', Promise.resolve(root));
    expect(await meta.get('__proto__')).toBeUndefined();
    expect(await meta.get('constructor')).toBeUndefined();
    const state = JSON.parse('{"__proto__":{"remoteId":"file-A"},"constructor":{"remoteId":"file-B"}}');
    state.__proto__.bytes = new Uint8Array([1, 2, 3]);
    await meta.set('__proto__', state);
    await meta.set('constructor', { files: state });
    const fresh = new OpfsMetadata('ws-prototype-keys', Promise.resolve(root));
    const restored = await fresh.get<Record<string, { remoteId: string; bytes?: Uint8Array }>>('__proto__');
    expect(Object.keys(restored!)).toEqual(['__proto__', 'constructor']);
    expect(restored!.__proto__).toMatchObject({ remoteId: 'file-A', bytes: new Uint8Array([1, 2, 3]) });
    expect(restored!.constructor).toMatchObject({ remoteId: 'file-B' });
    expect(await fresh.get('constructor')).toEqual({ files: state });
  });

  it('工作区身份读取权限错误及空文件均不触发重建', async () => {
    const { root, tree } = mockRoot();
    await ensureWorkspaceId(root);
    const node = tree.children!.get('.md-editor')!.children!.get('workspace-id')!;
    const identity = node.bytes!.slice();
    const metaDir = await root.getDirectoryHandle('.md-editor');
    vi.spyOn(root, 'getDirectoryHandle').mockResolvedValue(metaDir);
    const original = metaDir.getFileHandle.bind(metaDir);
    const fail = vi.spyOn(metaDir, 'getFileHandle').mockRejectedValue(new DOMException('读取权限不足', 'NotAllowedError'));
    await expect(ensureWorkspaceId(root)).rejects.toThrow('读取权限不足');
    expect(node.bytes).toEqual(identity);
    fail.mockImplementation(original);
    node.bytes = new Uint8Array();
    await expect(ensureWorkspaceId(root)).rejects.toThrow('身份文件为空');
    expect(node.bytes).toEqual(new Uint8Array());
  });

  it('无 Web Locks 环境也串行化同进程多个实例，失败后锁仍可用', async () => {
    vi.stubGlobal('navigator', {});
    try {
      const { root } = mockRoot();
      const a = new OpfsMetadata('ws-fallback', Promise.resolve(root));
      const b = new OpfsMetadata('ws-fallback', Promise.resolve(root));
      await Promise.all([a.set('a', 1), b.set('b', 2)]);
      await expect(a.update('a', () => { throw new Error('更新失败'); })).rejects.toThrow('更新失败');
      await b.set('c', 3);
      expect((await a.keys()).sort()).toEqual(['a', 'b', 'c']);
      expect(await a.get('a')).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('两个工作区实例同时删除不同文件，回收站同时保留两份可恢复正文', async () => {
    const { root } = mockRoot();
    const a = new WorkspaceService(new FileSystemAccessStorage(root), new OpfsMetadata('ws-trash-race', Promise.resolve(root)));
    const b = new WorkspaceService(new FileSystemAccessStorage(root), new OpfsMetadata('ws-trash-race', Promise.resolve(root)));
    await a.init();
    await b.init();
    await a.createDocument('a.md', 'A 的正文');
    await a.createDocument('b.md', 'B 的正文');
    await Promise.all([a.deleteToTrash('a.md'), b.deleteToTrash('b.md')]);
    const trash = await a.listTrash();
    expect(trash.map((entry) => entry.path).sort()).toEqual(['a.md', 'b.md']);
    expect(trash.map((entry) => new TextDecoder().decode(entry.bytes)).sort()).toEqual(['A 的正文', 'B 的正文']);
  });

  it('两个实例同时写入不同键也必须保留全部数据', async () => {
    const { root } = mockRoot();
    const a = new OpfsMetadata('ws-parallel', Promise.resolve(root));
    const b = new OpfsMetadata('ws-parallel', Promise.resolve(root));
    await Promise.all([a.get('trash'), b.get('trash')]);
    await Promise.all([a.set('trash', ['重要稿']), b.set('recent', ['a.md'])]);
    const fresh = new OpfsMetadata('ws-parallel', Promise.resolve(root));
    expect(await fresh.get('trash')).toEqual(['重要稿']);
    expect(await fresh.get('recent')).toEqual(['a.md']);
  });

  it('另一实例写入后读取同一个键应得到新值，避免基于旧缓存追加回收站', async () => {
    const { root } = mockRoot();
    const a = new OpfsMetadata('ws-fresh-read', Promise.resolve(root));
    const b = new OpfsMetadata('ws-fresh-read', Promise.resolve(root));
    await b.get('trash');
    await a.set('trash', ['第一份']);
    const entries = await b.get<string[]>('trash') ?? [];
    await b.set('trash', [...entries, '第二份']);
    expect(await new OpfsMetadata('ws-fresh-read', Promise.resolve(root)).get('trash'))
      .toEqual(['第一份', '第二份']);
  });

  it('set → get → delete → keys（跨实例恢复）', async () => {
    const { root } = mockRoot();
    const meta1 = new OpfsMetadata('ws-test', Promise.resolve(root));
    await meta1.set('recent', ['a.md']);
    await meta1.set('trash', [{ id: 't1' }]);

    // 模拟重开：新实例从同一根读取
    const meta2 = new OpfsMetadata('ws-test', Promise.resolve(root));
    expect(await meta2.get<string[]>('recent')).toEqual(['a.md']);
    expect((await meta2.keys('tr')).length).toBe(1);
    await meta2.delete('recent');
    expect(await meta2.get('recent')).toBeUndefined();
  });

  it('R07：不同工作区身份的元数据相互隔离（同名文档也不串用）', async () => {
    const rootA = mockRoot();
    const rootB = mockRoot();
    const metaA = new OpfsMetadata('workspace-A', Promise.resolve(rootA.root));
    const metaB = new OpfsMetadata('workspace-B', Promise.resolve(rootB.root));

    await metaA.set('rev:note.md', [{ text: 'ONLY_WORKSPACE_A' }]);
    await metaB.set('rev:note.md', [{ text: 'ONLY_WORKSPACE_B' }]);

    expect((await metaA.get('rev:note.md'))[0].text).toBe('ONLY_WORKSPACE_A');
    expect((await metaB.get('rev:note.md'))[0].text).toBe('ONLY_WORKSPACE_B');

    // 重开后（新实例）依旧隔离
    expect((await new OpfsMetadata('workspace-A', Promise.resolve(rootA.root)).get('rev:note.md'))[0].text)
      .toBe('ONLY_WORKSPACE_A');
  });

  it('R08：回收站 bytes 跨实例恢复为 Uint8Array（中文/二进制），旧格式兼容', async () => {
    const { root } = mockRoot();
    const bytes = new TextEncoder().encode('# 恢复这些字节\n\r\nRESTORE_THESE_BYTES');
    const meta1 = new OpfsMetadata('ws-bytes', Promise.resolve(root));
    await meta1.set('trash', [{ id: 't1', path: 'notes/a.md', bytes, deletedAt: 1 }]);

    // 重载（新实例）：bytes 必须还原为等值 Uint8Array
    const meta2 = new OpfsMetadata('ws-bytes', Promise.resolve(root));
    const entry = (await meta2.get('trash'))[0];
    expect(entry.bytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(entry.bytes)).toBe(new TextDecoder().decode(bytes));

    // 旧格式兼容：JSON.stringify(Uint8Array) 产生的数字键对象也能还原
    const legacyDir = await (await root.getDirectoryHandle('.md-editor-meta', { create: true }))
      .getDirectoryHandle('ws-legacy', { create: true });
    const legacyFile = await legacyDir.getFileHandle('meta.json', { create: true });
    const legacyWritable = await legacyFile.createWritable();
    await legacyWritable.write(
      new TextEncoder().encode(JSON.stringify({ trash: [{ id: 'old', bytes: { 0: 82, 1: 83, 2: 84 } }] })) as BufferSource,
    );
    await legacyWritable.close();
    const meta3 = new OpfsMetadata('ws-legacy', Promise.resolve(root));
    const legacyEntry = (await meta3.get('trash'))[0];
    expect(legacyEntry.bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(legacyEntry.bytes)).toEqual([82, 83, 84]);
  });

  it('CR02：两个实例交替写入不同键，互不覆盖（回收站记录不丢）', async () => {
    const { root } = mockRoot();
    // 实例 A、B 同时打开同一工作区并各自完成首次加载
    const metaA = new OpfsMetadata('ws-multi', Promise.resolve(root));
    const metaB = new OpfsMetadata('ws-multi', Promise.resolve(root));
    await metaA.get('trash');
    await metaB.get('trash');

    // A 把文件移入回收站；B 随后只更新最近列表（各自持旧缓存）
    await metaA.set('trash', [{ id: 't1', path: 'important.md' }]);
    await metaB.set('recent', ['important.md']);

    // 重开后的新实例必须同时看到两处写入
    const meta3 = new OpfsMetadata('ws-multi', Promise.resolve(root));
    expect(await meta3.get('trash')).toEqual([{ id: 't1', path: 'important.md' }]);
    expect(await meta3.get('recent')).toEqual(['important.md']);
  });

  it('CR02：实例删除的键在合并写回后保持删除', async () => {
    const { root } = mockRoot();
    const metaA = new OpfsMetadata('ws-del', Promise.resolve(root));
    await metaA.set('trash', ['x']);
    const metaB = new OpfsMetadata('ws-del', Promise.resolve(root));
    await metaB.get('trash');
    await metaA.delete('trash');
    await metaB.set('recent', ['y']);
    const meta3 = new OpfsMetadata('ws-del', Promise.resolve(root));
    expect(await meta3.get('trash')).toBeUndefined();
    expect(await meta3.get('recent')).toEqual(['y']);
  });

  it('R07：ensureWorkspaceId 为同一目录返回稳定身份（模拟重开）', async () => {
    const { root, tree } = mockRoot();
    const id1 = await ensureWorkspaceId(root);
    const id2 = await ensureWorkspaceId(root);
    expect(id1).toBe(id2);
    // 身份写入目录内（.md-editor/workspace-id），随目录走
    expect(tree.children.has('.md-editor')).toBe(true);
  });
});

describe('第四轮：同实例并发 flush 串行化', () => {
  it('交错的 set/delete 不丢键（fire-and-forget 调用场景）', async () => {
    const { root } = mockRoot();
    const meta = new OpfsMetadata('ws-concurrent', Promise.resolve(root));
    await meta.get('trash');
    // 模拟上层 fire-and-forget：删除入回收站与更新最近列表并发发出
    const p1 = meta.set('trash', [{ id: 't1', path: 'a.md' }]);
    const p2 = meta.set('recent', ['a.md']);
    const p3 = meta.delete('recent');
    await Promise.all([p1, p2, p3]);
    const reloaded = new OpfsMetadata('ws-concurrent', Promise.resolve(root));
    // trash 必须存活：它先于 delete 完成，但旧实现下后完成的 flush
    // 可能用不含 trash 的旧快照覆盖整份文件
    expect(await reloaded.get('trash')).toEqual([{ id: 't1', path: 'a.md' }]);
    expect(await reloaded.get('recent')).toBeUndefined();
  });
});
