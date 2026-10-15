import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExternalChangeError } from '@md/storage-contracts';

const fixture = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  dirs: new Set<string>(),
  failRename: false,
  stat: vi.fn(),
}));
vi.mock('@tauri-apps/api/path', () => ({
  appDataDir: async () => '/app-data',
  join: async (...parts: string[]) => parts.join('/'),
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({}));
vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: async (path: string) => fixture.files.has(path) || fixture.dirs.has(path),
  mkdir: async (path: string) => { fixture.dirs.add(path); },
  readFile: async (path: string) => {
    const bytes = fixture.files.get(path);
    if (!bytes) throw new Error('文件不存在');
    return bytes.slice();
  },
  writeFile: async (path: string, bytes: Uint8Array) => { fixture.files.set(path, bytes.slice()); },
  rename: async (from: string, to: string) => {
    if (fixture.failRename) throw new Error('替换失败');
    fixture.files.set(to, fixture.files.get(from)!);
    fixture.files.delete(from);
  },
  remove: async (path: string) => { fixture.files.delete(path); },
  stat: fixture.stat,
}));

import { TauriMetadata, TauriStorage } from '../src/index.js';

afterEach(() => {
  fixture.files.clear();
  fixture.dirs.clear();
  fixture.failRename = false;
  fixture.stat.mockReset();
});

describe('原生存储适配回归', () => {
  it('持续外部写入时不返回不一致快照', async () => {
    fixture.files.set('/workspace/a.md', new TextEncoder().encode('原稿'));
    let version = 0;
    fixture.stat.mockImplementation(async () => ({ mtime: new Date(++version) }));
    await expect(new TauriStorage('/workspace').readWithStat('a.md')).rejects.toBeInstanceOf(ExternalChangeError);
    expect(fixture.stat).toHaveBeenCalledTimes(6);
  });

  it('多个实例同时写不同键以及原子追加同键均不丢失', async () => {
    const a = new TauriMetadata('/workspace');
    const b = new TauriMetadata('/workspace');
    await Promise.all([a.set('trash', ['原稿']), b.set('recent', ['a.md'])]);
    await Promise.all([
      a.update<string[]>('trash', (items = []) => [...items, 'A']),
      b.update<string[]>('trash', (items = []) => [...items, 'B']),
    ]);
    const fresh = new TauriMetadata('/workspace');
    expect(await fresh.get('trash')).toEqual(['原稿', 'A', 'B']);
    expect(await fresh.get('recent')).toEqual(['a.md']);
  });

  it('元数据文件替换失败保留旧内容，故障解除后可重试', async () => {
    const meta = new TauriMetadata('/workspace');
    await meta.set('trash', ['旧稿']);
    fixture.failRename = true;
    await expect(meta.set('trash', ['新稿'])).rejects.toThrow('替换失败');
    expect(await new TauriMetadata('/workspace').get('trash')).toEqual(['旧稿']);
    expect([...fixture.files.keys()].some((path) => path.includes('.tmp-'))).toBe(false);
    fixture.failRename = false;
    await meta.set('trash', ['新稿']);
    expect(await new TauriMetadata('/workspace').get('trash')).toEqual(['新稿']);
  });
});
