// @vitest-environment node
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { unzipSync, zipSync } from 'fflate';
import { createBrowserWorkspace } from '../src/index.js';
import { WorkspaceService } from '@md/workspace-core';

describe('IndexedDB 存储适配（WEB-01 基础行为）', () => {
  it('写入 → 读取 → 重命名 → 删除', async () => {
    const { storage } = await createBrowserWorkspace();
    const bytes = new TextEncoder().encode('# 浏览器工作区');
    await storage.write('notes/a.md', bytes);
    expect(new TextDecoder().decode(await storage.read('notes/a.md'))).toContain('浏览器工作区');

    await storage.rename('notes/a.md', 'notes/b.md');
    await expect(storage.read('notes/a.md')).rejects.toThrow('文件不存在');

    await storage.remove('notes/b.md');
    await expect(storage.read('notes/b.md')).rejects.toThrow('文件不存在');
  });

  it('元数据 KV 读写与键枚举', async () => {
    const { metadata } = await createBrowserWorkspace();
    await metadata.set('recent', ['a.md', 'b.md']);
    await metadata.set('rev:a.md', [{ id: 'r1' }]);
    expect(await metadata.get<string[]>('recent')).toEqual(['a.md', 'b.md']);
    expect((await metadata.keys('rev:')).length).toBe(1);
    await metadata.delete('recent');
    expect(await metadata.get('recent')).toBeUndefined();
  });

  it('外部修改检测：expectedMtimeMs 不匹配抛错', async () => {
    const { storage } = await createBrowserWorkspace();
    const first = await storage.write('a.md', new TextEncoder().encode('v1'));
    await storage.write('a.md', new TextEncoder().encode('外部'), {});
    // 以一个必然不同的旧 mtime 触发冲突
    await expect(
      storage.write('a.md', new TextEncoder().encode('本地'), { expectedMtimeMs: first.mtimeMs - 1000 }),
    ).rejects.toThrow('外部修改');
  });
});

describe('浏览器工作区端到端（存 → 关 → 重开 → 导出）', () => {
  it('WorkspaceService 基于 IndexedDB 完成完整回路', async () => {
    const boot = await createBrowserWorkspace();
    const ws = new WorkspaceService(boot.storage, boot.metadata, '回路测试');
    await ws.init();

    await ws.createDocument('notes/中文文档.md', '# 你好\n\n这是要保存的正文。');
    const asset = await ws.putAsset(new TextEncoder().encode('PNG'), 'image/png');

    // 模拟“关闭应用后重开”：全新实例
    const boot2 = await createBrowserWorkspace();
    const ws2 = new WorkspaceService(boot2.storage, boot2.metadata, '回路测试');
    await ws2.init();
    const reopened = await ws2.readDocument('notes/中文文档.md');
    expect(reopened.text).toContain('这是要保存的正文。');

    // 导出：全部文件可作为工作区包打包
    const all = await ws2.readAllFiles();
    const files: Record<string, Uint8Array> = {};
    for (const [p, b] of all) files[p] = b;
    const zipped = unzipSync(zipSync(files));
    expect(Object.keys(zipped)).toContain('notes/中文文档.md');
    expect(Object.keys(zipped)).toContain(asset);
  });
});
