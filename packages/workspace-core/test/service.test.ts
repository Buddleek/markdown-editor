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
