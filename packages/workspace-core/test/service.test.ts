import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { importWorkspacePackage, resolveRelativeLink, WorkspaceService } from '../src/index.js';
import {
  ExternalChangeError,
  type MetadataStore,
  type StatInfo,
  type StorageProvider,
  type WorkspaceBootstrap,
} from '@md/storage-contracts';

/** 内存实现：与 storage-browser 同一契约，用于服务层逻辑验证。 */
class MemoryStorage implements StorageProvider {
  readonly kind = 'memory' as const;
  readonly displayName = '内存（测试）';
  files = new Map<string, { bytes: Uint8Array; mtimeMs: number }>();
  declare listAll?: () => Promise<StatInfo[]>;

  async init() {}
  async list(): Promise<StatInfo[]> {
    return [...this.files.entries()].map(([path, f]) => ({ path, kind: 'file' as const, size: f.bytes.byteLength, mtimeMs: f.mtimeMs }));
  }
  async read(path: string) {
    const f = this.files.get(path);
    if (!f) throw new Error(`文件不存在：${path}`);
    return f.bytes;
  }
  async write(path: string, bytes: Uint8Array, opts?: { expectedMtimeMs?: number }) {
    const prev = this.files.get(path);
    if (prev && opts?.expectedMtimeMs !== undefined && prev.mtimeMs !== opts.expectedMtimeMs) {
      throw new ExternalChangeError(path);
    }
    this.files.set(path, { bytes, mtimeMs: Date.now() });
    return { mtimeMs: Date.now(), size: bytes.byteLength };
  }
  async rename(from: string, to: string) {
    const f = await this.read(from);
    if (this.files.has(to)) throw new Error(`目标已存在：${to}`);
    this.files.delete(from);
    this.files.set(to, { bytes: f, mtimeMs: Date.now() });
  }
  async remove(path: string, opts?: { recursive?: boolean }) {
    if (this.files.delete(path)) return;
    if (opts?.recursive) {
      for (const key of [...this.files.keys()]) {
        if (key.startsWith(`${path}/`)) this.files.delete(key);
      }
      return;
    }
    throw new Error(`文件不存在：${path}`);
  }
}

class MemoryMetadata implements MetadataStore {
  map = new Map<string, unknown>();
  async get<T>(key: string) {
    return this.map.get(key) as T | undefined;
  }
  async set(key: string, value: unknown) {
    this.map.set(key, value);
  }
  async delete(key: string) {
    this.map.delete(key);
  }
  async keys(prefix?: string) {
    const all = [...this.map.keys()];
    return prefix ? all.filter((k) => k.startsWith(prefix)) : all;
  }
}

async function makeWs() {
  const storage = new MemoryStorage();
  const metadata = new MemoryMetadata();
  const ws = new WorkspaceService(storage, metadata, '测试工作区');
  await ws.init();
  return { ws, storage, metadata };
}

describe('恢复和同步条件操作保护', () => {
  it.each(['write', 'remove', 'move'] as const)('异步读取期间取消后禁止 %s 提交', async (operation) => {
    const { ws, storage } = await makeWs();
    const original = new TextEncoder().encode('本地正文');
    await ws.createDocument('a.md', '本地正文');
    const controller = new AbortController();
    const read = storage.read.bind(storage);
    storage.read = async (path) => {
      const bytes = await read(path);
      controller.abort();
      return bytes;
    };
    const guard = () => controller.signal.throwIfAborted();
    const action = operation === 'write' ? ws.writeFileIfUnchanged('a.md', new Uint8Array([1]), original, guard)
      : operation === 'remove' ? ws.removeFileIfUnchanged('a.md', original, guard)
      : ws.moveFileIfUnchanged('a.md', 'b.md', original, guard);
    await expect(action).rejects.toThrow();
    expect(await read('a.md')).toEqual(original);
    expect(storage.files.has('b.md')).toBe(false);
  });
  it('备份等待期间正文改变，即使时间戳相同也拒绝历史覆盖', async () => {
    const { ws, storage, metadata } = await makeWs();
    await ws.createDocument('a.md', '当前原稿');
    const revision = await ws.addRevision('a.md', '历史正文', 'manual');
    const set = metadata.set.bind(metadata);
    metadata.set = async (key, value) => {
      await set(key, value);
      if (key === 'rev:a.md') {
        const previous = storage.files.get('a.md')!;
        storage.files.set('a.md', { ...previous, bytes: strToU8('备份期间的新稿') });
      }
    };
    await expect(ws.restoreRevision('a.md', revision.id)).rejects.toBeInstanceOf(ExternalChangeError);
    expect((await ws.readDocument('a.md')).text).toBe('备份期间的新稿');
    expect((await ws.listRevisions('a.md'))[0]?.text).toBe('当前原稿');
  });

  it('无法无损备份的非 UTF-8 文件拒绝恢复且原字节保留', async () => {
    const { ws, storage } = await makeWs();
    const revision = await ws.addRevision('a.md', '历史正文', 'manual');
    const bytes = new Uint8Array([0xff, 0xfe, 0x80]);
    await storage.write('a.md', bytes);
    await expect(ws.restoreRevision('a.md', revision.id)).rejects.toThrow('UTF-8');
    expect(await storage.read('a.md')).toEqual(bytes);
    expect(await ws.listRevisions('a.md')).toHaveLength(1);
  });

  it('条件移动和删除拒绝新版本及目标占用，成功操作保留完整字节', async () => {
    const { ws, storage } = await makeWs();
    await ws.createDocument('a.md', '新稿');
    expect(await ws.removeFileIfUnchanged('a.md', strToU8('旧稿'))).toBe(false);
    expect(await ws.moveFileIfUnchanged('a.md', 'b.md', strToU8('旧稿'))).toBe(false);
    await ws.createDocument('b.md', '目标占用');
    expect(await ws.moveFileIfUnchanged('a.md', 'b.md', strToU8('新稿'))).toBe(false);
    expect(await ws.moveFileIfUnchanged('a.md', 'c.md', strToU8('新稿'))).toBe(true);
    expect(await storage.read('c.md')).toEqual(strToU8('新稿'));
    expect(await ws.removeFileIfUnchanged('c.md', strToU8('新稿'))).toBe(true);
    expect(storage.files.has('c.md')).toBe(false);
    expect((await ws.readDocument('b.md')).text).toBe('目标占用');
  });

  it('条件删除等待已经开始的编辑器保存，并保留保存后的新稿', async () => {
    const { ws, storage } = await makeWs();
    await ws.createDocument('a.md', '原稿');
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const write = storage.write.bind(storage);
    storage.write = async (path, bytes, options) => {
      started();
      await waiting;
      return write(path, bytes, options);
    };
    const save = ws.writeDocument('a.md', '正在保存的新稿', { newline: 'lf', bom: false });
    await entered;
    const remove = ws.removeFileIfUnchanged('a.md', strToU8('原稿'));
    release();
    await save;
    expect(await remove).toBe(false);
    expect((await ws.readDocument('a.md')).text).toBe('正在保存的新稿');
  });

  it('回收站备份期间的新写入不会被删除', async () => {
    const { ws, storage, metadata } = await makeWs();
    await ws.createDocument('a.md', '原稿');
    const set = metadata.set.bind(metadata);
    metadata.set = async (key, value) => {
      await set(key, value);
      if (key === 'trash') await storage.write('a.md', strToU8('新稿'));
    };
    await expect(ws.deleteToTrash('a.md')).rejects.toBeInstanceOf(ExternalChangeError);
    expect((await ws.readDocument('a.md')).text).toBe('新稿');
  });
});

describe('导入路径与 Markdown 引用回归', () => {
  it.each(['.git/config', 'nested/node_modules/pkg/a.md', '.md-editor-cache/state', '.md-editor-write-orphan.tmp'])
  ('忽略路径 %s 拒绝整批导入，清单外现有内容保持不变', async (path) => {
    const { ws, storage } = await makeWs();
    await storage.write(path, strToU8('不可覆盖的现有内容'));
    const list = storage.list.bind(storage);
    storage.list = async () => (await list()).filter((entry) => entry.path !== path);
    await expect(importWorkspacePackage(ws, zipSync({
      'first.md': strToU8('不得部分写入'), [path]: strToU8('覆盖内容'),
    }))).rejects.toThrow('不能导入存储忽略');
    expect(await storage.read(path)).toEqual(strToU8('不可覆盖的现有内容'));
    expect(storage.files.has('first.md')).toBe(false);
    await expect(ws.importFiles([{ name: 'new.md', bytes: strToU8('内容') }], 'nested/.GIT'))
      .rejects.toThrow('不能导入存储忽略');
  });

  it('ZIP 中完全同名的多条记录在解压覆盖之前拒绝', async () => {
    const { ws, storage } = await makeWs();
    const zip = zipSync({ 'a.md': strToU8('A'), 'b.md': strToU8('B') });
    // 将第二条记录的本地文件名和中央目录名称都改成 a.md，内容和 CRC 保持合法。
    const oldName = strToU8('b.md');
    for (let i = 0; i <= zip.length - oldName.length; i++) {
      if (oldName.every((byte, j) => zip[i + j] === byte)) zip[i] = 'a'.charCodeAt(0);
    }
    await expect(importWorkspacePackage(ws, zip)).rejects.toThrow('重复');
    expect(storage.files.has('a.md')).toBe(false);
  });

  it('隐藏文件及隐式目录参与查重，拖拽和 ZIP 导入均不覆盖', async () => {
    const { ws, storage } = await makeWs();
    await storage.write('.config', strToU8('保留配置'));
    await storage.write('folder/a.md', strToU8('保留目录'));
    expect(await ws.importFiles([{ name: '.config', bytes: strToU8('拖拽配置') }])).toEqual(['.config (1)']);
    expect(await ws.importEntries([
      { path: '.config', bytes: strToU8('包内配置') },
      { path: 'folder', bytes: strToU8('包内文件') },
    ])).toEqual(['.config (2)', 'folder (1)']);
    expect(await storage.read('.config')).toEqual(strToU8('保留配置'));
    expect(await storage.read('folder/a.md')).toEqual(strToU8('保留目录'));
  });

  it('等价路径重复和文件/子路径冲突在任何写入前整体拒绝', async () => {
    const { ws, storage } = await makeWs();
    const before = [...storage.files.keys()];
    await expect(importWorkspacePackage(ws, zipSync({
      'first.md': strToU8('不得写入'), 'a.md': strToU8('A'), './a.md': strToU8('B'),
    }))).rejects.toThrow('重复');
    await expect(ws.importEntries([
      { path: 'first.md', bytes: strToU8('不得写入') },
      { path: 'folder/file.md', bytes: strToU8('A') },
      { path: 'folder', bytes: strToU8('B') },
    ])).rejects.toThrow('父路径');
    expect([...storage.files.keys()]).toEqual(before);
  });

  it('分配目标后出现的并发文件不会被覆盖', async () => {
    const { ws, storage } = await makeWs();
    const conditional = ws.writeFileIfUnchanged.bind(ws);
    ws.writeFileIfUnchanged = async (path, bytes, expected) => {
      await storage.write(path, strToU8('并发创建'));
      return conditional(path, bytes, expected);
    };
    await expect(ws.importEntries([{ path: 'a.md', bytes: strToU8('包内文件') }])).rejects.toBeInstanceOf(ExternalChangeError);
    expect(await storage.read('a.md')).toEqual(strToU8('并发创建'));
  });

  it('括号、标题、引用式链接正确改写，代码示例保持原文', async () => {
    const { ws } = await makeWs();
    await ws.createDocument('target (1).md', '原有文件');
    const source = '[正文](target%20(1).md "标题")\n![图片](<target (1).md>)\n\n[引用][id]\n\n[id]: target%20(1).md#h "标题"\n\n`[代码](target%20(1).md)`\n\n```md\n[示例](target%20(1).md)\n```';
    await ws.importEntries([
      { path: 'target (1).md', bytes: strToU8('导入文件') },
      { path: 'source.md', bytes: strToU8(source) },
    ]);
    const rewritten = (await ws.readDocument('source.md')).text;
    expect(rewritten).toContain('[正文](target%20(1)%20(1).md "标题")');
    expect(rewritten).toContain('![图片](<target%20(1)%20(1).md>)');
    expect(rewritten).toContain('[id]: target%20(1)%20(1).md#h "标题"');
    expect(rewritten).toContain('`[代码](target%20(1).md)`');
    expect(rewritten).toContain('```md\n[示例](target%20(1).md)\n```');
  });
});

describe('持续外部写入保护', () => {
  it('读取一直无法获得稳定版本时必须报冲突，不能拼接旧正文和新基线', async () => {
    const { ws, storage } = await makeWs();
    await ws.createDocument('a.md', '最初正文');
    storage.read = async (path: string) => {
      const file = storage.files.get(path)!;
      const old = file.bytes;
      storage.files.set(path, { bytes: new TextEncoder().encode('外部新版本'), mtimeMs: file.mtimeMs + 1 });
      return old;
    };
    await expect(ws.readDocument('a.md')).rejects.toBeInstanceOf(ExternalChangeError);
  });
});

describe('大工作区操作不得依赖截断的界面列表', () => {
  it('已存在文件不能因列表截断被新建覆盖，备份和目录移动包含全部文件', async () => {
    const { ws, storage } = await makeWs();
    await ws.createDocument('notes/first.md', '第一篇');
    await ws.createDocument('notes/hidden-by-cap.md', '重要稿件');
    const complete = storage.list.bind(storage);
    storage.listAll = complete;
    storage.list = async () => (await complete()).filter((entry) => entry.path === 'notes/first.md');
    await expect(ws.createDocument('notes/hidden-by-cap.md', '覆盖')).rejects.toThrow('已存在');
    expect(new TextDecoder().decode((await ws.readAllFiles()).get('notes/hidden-by-cap.md'))).toBe('重要稿件');
    await ws.renamePath('notes', 'moved');
    expect(new TextDecoder().decode(await storage.read('moved/hidden-by-cap.md'))).toBe('重要稿件');
    expect(storage.files.has('notes/hidden-by-cap.md')).toBe(false);
  });
});

describe('WorkspaceService 文档操作', () => {
  it('创建 → 读取 → 写入保留编码元信息', async () => {
    const { ws } = await makeWs();
    await ws.createDocument('notes/计划.md', '# 计划\n\n内容');
    const doc = await ws.readDocument('notes/计划.md');
    expect(doc.text).toContain('# 计划');
    expect(doc.encodingOk).toBe(true);

    await ws.writeDocument('notes/计划.md', '# 计划 v2', { newline: doc.newline, bom: doc.hadBom });
    expect((await ws.readDocument('notes/计划.md')).text).toBe('# 计划 v2');
  });

  it('listFiles 隐藏 .md-editor，暴露 md 与附件', async () => {
    const { ws } = await makeWs();
    await ws.createDocument('notes/a.md', 'x');
    await ws.putAsset(new TextEncoder().encode('png'), 'image/png');
    const files = await ws.listFiles();
    expect(files.every((f) => !f.path.startsWith('.md-editor'))).toBe(true);
    expect(files.some((f) => f.path.startsWith('assets/'))).toBe(true);
  });

  it('重命名（含目录）更新历史键与最近列表', async () => {
    const { ws } = await makeWs();
    await ws.createDocument('notes/a.md', '内容');
    await ws.pushRecent('notes/a.md');
    await ws.addRevision('notes/a.md', '内容', 'manual');
    await ws.renamePath('notes', 'docs');
    expect(await ws.readDocument('docs/a.md')).toBeTruthy();
    expect(await ws.listRevisions('docs/a.md')).toHaveLength(1);
    expect(await ws.getRecent()).toEqual(['docs/a.md']);
  });

  it('删除 → 回收站 → 恢复（路径占用时自动改名）', async () => {
    const { ws } = await makeWs();
    await ws.createDocument('notes/a.md', 'v1');
    await ws.createDocument('notes/b.md', '占位');
    await ws.deleteToTrash('notes/a.md');
    await ws.createDocument('notes/a.md', '新文件');
    const restored = await ws.restoreFromTrash((await ws.listTrash())[0]!.id);
    expect(restored).toBe('notes/a (1).md');
    expect((await ws.readDocument(restored)).text).toBe('v1');
    expect((await ws.readDocument('notes/a.md')).text).toBe('新文件');
  });

  it('历史快照：容量上限与恢复前备份', async () => {
    const { ws } = await makeWs();
    await ws.createDocument('a.md', 'v0');
    for (let i = 1; i <= 35; i++) await ws.addRevision('a.md', `v${i}`, 'auto');
    expect((await ws.listRevisions('a.md')).length).toBeLessThanOrEqual(30);

    await ws.writeDocument('a.md', '当前正文', { newline: 'lf', bom: false });
    const revs = await ws.listRevisions('a.md');
    const targetText = revs[0]!.text;
    const targetId = revs[0]!.id;
    await ws.restoreRevision('a.md', targetId);
    expect((await ws.readDocument('a.md')).text).toBe(targetText);
    const after = await ws.listRevisions('a.md');
    expect(after[0]!.source).toBe('pre-restore');
  });

  it('maybeAutoRevision：首次建基线；内容未变或间隔未到不重复记录', async () => {
    const { ws } = await makeWs();
    await ws.createDocument('a.md', '内容');
    expect(await ws.maybeAutoRevision('a.md', '内容')).toBe(true); // 首次建立基线
    expect(await ws.maybeAutoRevision('a.md', '内容')).toBe(false); // 哈希相同
    expect(await ws.maybeAutoRevision('a.md', '新内容')).toBe(false); // 内容变了但距上次快照不足 2 分钟
  });

  it('附件按内容哈希去重', async () => {
    const { ws } = await makeWs();
    const bytes = new TextEncoder().encode('same-bytes');
    const p1 = await ws.putAsset(bytes, 'image/png');
    const p2 = await ws.putAsset(bytes, 'image/png');
    expect(p1).toBe(p2);
    expect(p1.startsWith('assets/')).toBe(true);
    expect(p1.endsWith('.png')).toBe(true);
  });

  it('导入冲突自动改名', async () => {
    const { ws } = await makeWs();
    await ws.createDocument('a.md', '');
    const written = await ws.importFiles([{ name: 'a.md', bytes: new TextEncoder().encode('x') }]);
    expect(written).toEqual(['a (1).md']);
  });

  it('工作区包导入：保留目录结构、冲突改名、跳过 .md-editor（EXPORT-01 逆向）', async () => {
    const { ws } = await makeWs();
    await ws.createDocument('notes/欢迎.md', '当前内容');
    const zip = zipSync({
      'notes/欢迎.md': strToU8('包内内容'),
      'notes/新文档.md': strToU8('# 新文档'),
      'assets/abc.png': new Uint8Array([1, 2, 3]),
      '.md-editor/workspace.json': strToU8('{"name":"别的机器上的工作区"}'),
    });

    const result = await importWorkspacePackage(ws, zip);
    expect(result.imported).toEqual(['notes/欢迎 (1).md', 'notes/新文档.md', 'assets/abc.png']);
    expect(result.skipped).toEqual(['.md-editor/workspace.json']);
    // 当前文档不被覆盖；包内同路径内容进了改名副本
    expect((await ws.readDocument('notes/欢迎.md')).text).toBe('当前内容');
    expect((await ws.readDocument('notes/欢迎 (1).md')).text).toBe('包内内容');
  });

  it('工作区包导入：zip 内穿越路径被拒绝', async () => {
    const { ws } = await makeWs();
    const zip = zipSync({ '../evil.md': strToU8('x') });
    await expect(importWorkspacePackage(ws, zip)).rejects.toThrow();
  });

  it('CR08：私有路径的等价表示（前导 ./、反斜杠）不得写入 .md-editor', async () => {
    const { ws } = await makeWs();
    const zip = zipSync({
      './.md-editor/workspace-id': strToU8('IMPORTED_WORKSPACE_ID'),
      '.md-editor\\workspace.json': strToU8('{"name":"evil"}'),
      '.md-editor2/合法.md': strToU8('LEGAL'),
    });
    const result = await importWorkspacePackage(ws, zip);
    // 两种私有路径等价表示都被跳过，合法的 .md-editor2 用户路径正常导入
    expect(result.skipped).toEqual(['.md-editor/workspace-id', '.md-editor/workspace.json']);
    expect(result.imported).toEqual(['.md-editor2/合法.md']);
  });

  it('CR09：导入改写保留链接的 query 与 fragment', async () => {
    const { ws } = await makeWs();
    await ws.createDocument('notes/target.md', 'EXISTING');
    const zip = zipSync({
      'notes/target.md': strToU8('IMPORTED_TARGET'),
      'notes/source.md': strToU8('[锚点](target.md#heading) 与 [查询](target.md?view=1#sec) 与 [不改](other.md#h)'),
    });
    const result = await importWorkspacePackage(ws, zip);
    expect(result.imported).toContain('notes/target (1).md');
    const source = await ws.readDocument('notes/source.md');
    expect(source.text).toContain('[锚点](target%20(1).md#heading)');
    expect(source.text).toContain('[查询](target%20(1).md?view=1#sec)');
    expect(source.text).toContain('[不改](other.md#h)');
  });

  it('R10：重名导入后包内引用按映射改写，不指向现有无关文档', async () => {
    const { ws } = await makeWs();
    await ws.createDocument('notes/target.md', 'EXISTING_UNRELATED_DOC');
    const zip = zipSync({
      'notes/target.md': strToU8('IMPORTED_TARGET'),
      'notes/source.md': strToU8('[target](target.md) 与 ![附件](../assets/abc.png)'),
      'assets/abc.png': new Uint8Array([9, 9, 9]),
    });

    const result = await importWorkspacePackage(ws, zip);
    // 现有文件保持不变
    expect((await ws.readDocument('notes/target.md')).text).toBe('EXISTING_UNRELATED_DOC');
    // 导入的目标被改名
    expect(result.imported).toContain('notes/target (1).md');
    // 来源文档的引用按映射改写为从新位置出发的相对路径
    const source = (await ws.readDocument('notes/source.md')).text;
    expect(source).toBe('[target](target%20(1).md) 与 ![附件](../assets/abc.png)');
    // 改写后的链接解析回导入内容（空格转义可逆）
    expect(resolveRelativeLink('notes/source.md', 'target%20(1).md')).toBe('notes/target (1).md');
    expect((await ws.readDocument('notes/target (1).md')).text).toBe('IMPORTED_TARGET');
  });

  it('workspace.json 清单可写读（跨端迁移标识）', async () => {
    const { ws, storage } = await makeWs();
    await ws.setName('新名字');
    const raw = await storage.read('.md-editor/workspace.json');
    expect(JSON.parse(new TextDecoder().decode(raw))).toMatchObject({ name: '新名字', version: 1 });
  });
});

describe('P3：完整列举 listAllFiles（>5000 条目工作区）', () => {
  it('存储支持 listAll 时无上限；不支持时退回 list()；过滤与排序口径一致', async () => {
    const { ws, storage } = await makeWs();
    class CappedStorage {
      lastListTruncated = false;
      listAllCalls = 0;
      list() { return this.listAllRaw().slice(0, 2); }
      listAll() { this.listAllCalls += 1; return this.listAllRaw(); }
      listAllRaw() {
        return [".md-editor/meta.json", "b.md", "a.md", "a.txt"].map((p2) => ({ path: p2, kind: "file" as const, size: 1, mtimeMs: 1 }));
      }
    }
    Object.setPrototypeOf(storage, new CappedStorage());
    const capped = await ws.listFiles();
    expect(capped.map((f) => f.path)).toEqual(["b.md"]); // 截断的 UI 列表（前 2 条被 .md-editor 滤掉一条）
    const all = await ws.listAllFiles();
    expect(storage.listAllCalls).toBe(1);
    expect(all.map((f) => f.path)).toEqual(["a.md", "a.txt", "b.md"]); // 完整 + 过滤 .md-editor + zh 排序
  });
});

describe('外部修改保护（接口契约）', () => {
  it('expectedMtimeMs 不匹配时抛出 ExternalChangeError', async () => {
    const { ws } = await makeWs();
    await ws.createDocument('a.md', 'v1');
    // 直接改底层模拟外部修改
    const doc = await ws.readDocument('a.md');
    const storage = ws.storage as MemoryStorage;
    storage.files.set('a.md', { bytes: new TextEncoder().encode('外部修改'), mtimeMs: doc.mtimeMs + 1000 });
    await expect(
      ws.writeDocument('a.md', '本地编辑', { newline: 'lf', bom: false, expectedMtimeMs: doc.mtimeMs }),
    ).rejects.toThrow('外部修改');
  });
});

describe('bootstrap 契约', () => {
  it('WorkspaceBootstrap 结构满足平台引导需要', async () => {
    const { ws } = await makeWs();
    const boot: WorkspaceBootstrap = { storage: ws.storage, metadata: new MemoryMetadata() };
    expect(boot.storage.kind).toBe('memory');
  });
});

describe('CR04 readDocument 一致快照', () => {
  it('无 readWithStat 的存储：读取窗口内外部写入触发重试，不返回撕裂组合', async () => {
    const { ws } = await makeWs();
    const storage = ws.storage as MemoryStorage;
    await storage.write('doc.md', new TextEncoder().encode('OLD_DISK_CONTENT'));
    // 模拟外部写入恰好在「第一次列目录」与「读正文」之间发生
    const originalList = storage.list.bind(storage);
    let listCalls = 0;
    storage.list = async () => {
      listCalls += 1;
      if (listCalls === 2) {
        // 读正文前的这一次列表之后、读取完成前：外部更新落地
        await storage.write('doc.md', new TextEncoder().encode('EXTERNAL_UPDATE'));
      }
      return originalList();
    };
    const doc = await ws.readDocument('doc.md');
    // 撕裂组合（旧正文 + 新基线）不允许出现：要么读到旧文与旧时间，要么重读到一致的新版本
    if (doc.text === 'OLD_DISK_CONTENT') {
      const stat = (await storage.list()).find((s) => s.path === 'doc.md');
      expect(stat!.mtimeMs).toBe(doc.mtimeMs);
    } else {
      expect(doc.text).toBe('EXTERNAL_UPDATE');
    }
  });

  it('实现 readWithStat 的存储：bytes 与 mtime 原子返回', async () => {
    const { ws, storage } = await makeWs();
    (storage as unknown as { readWithStat: unknown }).readWithStat = async (path: string) => {
      const f = storage.files.get(path);
      if (!f) throw new Error(`文件不存在：${path}`);
      return { bytes: f.bytes, mtimeMs: f.mtimeMs, size: f.bytes.byteLength };
    };
    await storage.write('doc.md', new TextEncoder().encode('# 原子读取'));
    const doc = await ws.readDocument('doc.md');
    expect(doc.text).toBe('# 原子读取');
    expect(doc.mtimeMs).toBe(storage.files.get('doc.md')!.mtimeMs);
    expect(doc.size).toBe(storage.files.get('doc.md')!.bytes.byteLength);
  });
});

describe('第四轮：renamePath 大小写改名的边界（内存存储可同名异体并存）', () => {
  it('精确大小写的同名异体文件存在时，大小写改名被拒绝（不静默覆盖）', async () => {
    const { ws, storage } = await makeWs();
    await ws.createDocument('todo.md', '小写内容');
    // 同名异体并存只能来自存储层直写（同步/大小写敏感设备）——
    // createDocument 本身按大小写不敏感查重，会拒绝 TODO.md
    await storage.write('TODO.md', new TextEncoder().encode('大写内容'));
    await expect(ws.renamePath('todo.md', 'TODO.md')).rejects.toThrow('目标已存在');
    // 双方内容均未被破坏
    expect((await ws.readDocument('todo.md')).text).toBe('小写内容');
    expect((await ws.readDocument('TODO.md')).text).toBe('大写内容');
  });

  it('两跳中途失败：仍处临时名的文件回滚回原名，源文件可读', async () => {
    const { ws, storage } = await makeWs();
    await ws.createDocument('readme.md', '重要内容');
    // 注入故障：写入目标名（第二跳）时失败一次
    const originalWrite = storage.write.bind(storage);
    let failed = false;
    storage.write = async (path: string, bytes: Uint8Array, opts?: { expectedMtimeMs?: number }) => {
      if (path === 'Readme.md' && !failed) {
        failed = true;
        throw new Error('模拟写入故障');
      }
      return originalWrite(path, bytes, opts);
    };
    await expect(ws.renamePath('readme.md', 'Readme.md')).rejects.toThrow('模拟写入故障');
    // 回滚后源文件仍在且内容完整（临时名已被清掉）
    expect((await ws.readDocument('readme.md')).text).toBe('重要内容');
    const files = (await storage.list()).map((s) => s.path);
    expect(files.some((p) => p.includes('.renaming-tmp'))).toBe(false);
    // 故障解除后重试成功
    const renamed = await ws.renamePath('readme.md', 'Readme.md');
    void renamed;
    expect((await ws.readDocument('Readme.md')).text).toBe('重要内容');
  });
});

describe('恶意压缩包与符号链接语义（发布清单 7.4）', () => {
  it('嵌套穿越与盘符路径整体拒绝，工作区零写入', async () => {
    const { ws, storage } = await makeWs();
    await ws.createDocument('keep.md', '保留');
    const before = storage.files.size;
    await expect(
      importWorkspacePackage(ws, zipSync({ 'notes/../../evil.md': strToU8('x') })),
    ).rejects.toThrow();
    // 盘符绝对路径：原生端 join 遇盘符会替换基础目录，必须在此拦截
    await expect(
      importWorkspacePackage(ws, zipSync({ 'C:/evil.md': strToU8('y') })),
    ).rejects.toThrow();
    expect(storage.files.size).toBe(before);
  });

  it('NUL 字节路径拒绝', async () => {
    const { ws } = await makeWs();
    const zip = zipSync({ ['evil\0.md']: strToU8('x') });
    await expect(importWorkspacePackage(ws, zip)).rejects.toThrow();
  });

  it('符号链接语义结构性不成立：条目只产生普通文件字节', async () => {
    const { ws } = await makeWs();
    // fflate 解包只产生「名字 → 字节」的内存映射，从不物化文件系统符号链接；
    // 本地写路径只写普通文件——经典 symlink zip escape 在本管线结构性不成立，
    // 内容形如链接目标的条目就是普通文件。
    const zip = zipSync({ 'link.md': strToU8('../../secret') });
    const result = await importWorkspacePackage(ws, zip);
    expect(result.imported).toEqual(['link.md']);
    expect((await ws.readDocument('link.md')).text).toBe('../../secret');
  });

  it('MIME 不被信任：伪装成图片的脚本文本按不透明字节原样存储', async () => {
    const { ws, storage } = await makeWs();
    const zip = zipSync({ 'x.png': strToU8('<script>alert(1)</script>') });
    const result = await importWorkspacePackage(ws, zip);
    expect(result.imported).toEqual(['x.png']);
    const stored = storage.files.get('x.png');
    expect(new TextDecoder().decode(stored?.bytes)).toBe('<script>alert(1)</script>');
  });

  it('解压总体积超限整体拒绝（高压缩比包无法打爆内存），零写入', async () => {
    const { ws, storage } = await makeWs();
    const zip = zipSync({ 'big.bin': new Uint8Array(10_000).fill(65) });
    await expect(
      importWorkspacePackage(ws, zip, { maxTotalBytes: 1000 }),
    ).rejects.toThrow(/超过上限/);
    expect(storage.files.has('big.bin')).toBe(false);
  });
});
