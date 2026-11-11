import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExternalChangeError } from '@md/storage-contracts';

const fixture = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  dirs: new Set<string>(),
  failRename: false,
  failWrite: false,
  failReadPath: '',
  writeOptions: undefined as { createNew?: boolean; mode?: number } | undefined,
  afterWrite: undefined as (() => void) | undefined,
  watcher: undefined as ((event: { paths: string[]; type: unknown }) => void) | undefined,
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
    if (path === fixture.failReadPath) throw new Error('读取权限不足');
    const bytes = fixture.files.get(path);
    if (!bytes) throw new Error('文件不存在');
    return bytes.slice();
  },
  writeFile: async (path: string, bytes: Uint8Array, options?: { createNew?: boolean; mode?: number }) => {
    fixture.writeOptions = options;
    fixture.files.set(path, bytes.slice(0, fixture.failWrite ? 1 : bytes.length));
    if (fixture.failWrite) throw new Error('磁盘写入失败');
    fixture.afterWrite?.();
  },
  readDir: async (path: string) => [...fixture.files.keys()]
    .filter((file) => file.startsWith(`${path}/`) && !file.slice(path.length + 1).includes('/'))
    .map((file) => ({ name: file.slice(path.length + 1), isDirectory: false })),
  rename: async (from: string, to: string) => {
    if (fixture.failRename) throw new Error('替换失败');
    fixture.files.set(to, fixture.files.get(from)!);
    fixture.files.delete(from);
  },
  remove: async (path: string) => { fixture.files.delete(path); },
  stat: fixture.stat,
  watch: async (_path: string, onEvent: typeof fixture.watcher) => {
    fixture.watcher = onEvent;
    return () => undefined;
  },
}));

import { TauriMetadata, TauriStorage } from '../src/index.js';

afterEach(() => {
  fixture.files.clear();
  fixture.dirs.clear();
  fixture.failRename = false;
  fixture.failWrite = false;
  fixture.failReadPath = '';
  fixture.writeOptions = undefined;
  fixture.afterWrite = undefined;
  fixture.watcher = undefined;
  fixture.stat.mockReset();
});

describe('原生存储适配回归', () => {
  it('元数据往返保留原型同名键，包括嵌套状态与二进制值', async () => {
    const meta = new TauriMetadata('/workspace');
    expect(await meta.get('__proto__')).toBeUndefined();
    expect(await meta.get('constructor')).toBeUndefined();
    const state = JSON.parse('{"__proto__":{"remoteId":"file-A"},"constructor":{"remoteId":"file-B"}}');
    state.__proto__.bytes = new Uint8Array([1, 2, 3]);
    await meta.set('__proto__', state);
    await meta.set('constructor', { files: state });
    const fresh = new TauriMetadata('/workspace');
    const restored = await fresh.get<Record<string, { remoteId: string; bytes?: Uint8Array }>>('__proto__');
    expect(Object.keys(restored!)).toEqual(['__proto__', 'constructor']);
    expect(restored!.__proto__).toMatchObject({ remoteId: 'file-A', bytes: new Uint8Array([1, 2, 3]) });
    expect(restored!.constructor).toMatchObject({ remoteId: 'file-B' });
    expect(await fresh.get('constructor')).toEqual({ files: state });
  });

  it('工作区身份读取失败或内容为空时不重新生成 ID', async () => {
    const path = '/workspace/.md-editor/workspace-id';
    const identity = new TextEncoder().encode('existing-workspace-id');
    fixture.files.set(path, identity);
    fixture.failReadPath = path;
    await expect(new TauriMetadata('/workspace').get('sync')).rejects.toThrow('读取权限不足');
    expect(fixture.files.get(path)).toEqual(identity);
    fixture.failReadPath = '';
    fixture.files.set(path, new Uint8Array());
    await expect(new TauriMetadata('/workspace').get('sync')).rejects.toThrow('身份文件为空');
    expect(fixture.files.get(path)).toEqual(new Uint8Array());
  });

  it('原子替换事件过滤临时路径但保留目标文件通知', () => {
    const changed = vi.fn();
    const stop = new TauriStorage('/workspace').watch(changed);
    fixture.watcher!({
      paths: ['/workspace/.md-editor-write-123.tmp', '/workspace/a.md'],
      type: { modify: { kind: 'rename' } },
    });
    expect(changed).toHaveBeenCalledWith([{ type: 'modified', path: 'a.md' }]);
    stop();
  });

  it.each(['写入', '替换'])('正文%s失败保留完整旧稿并清理临时文件', async (phase) => {
    const previous = new TextEncoder().encode('必须完整保留的原稿');
    fixture.files.set('/workspace/a.md', previous);
    fixture.stat.mockResolvedValue({ mtime: new Date(1000), mode: 0o600 });
    fixture.failWrite = phase === '写入';
    fixture.failRename = phase === '替换';
    await expect(new TauriStorage('/workspace').write('a.md', new TextEncoder().encode('新稿'))).rejects.toThrow();
    expect(fixture.files.get('/workspace/a.md')).toEqual(previous);
    expect([...fixture.files.keys()]).toEqual(['/workspace/a.md']);
  });

  it('原子保存成功，保留权限位并且临时文件不参与完整列表', async () => {
    fixture.files.set('/workspace/a.md', new TextEncoder().encode('原稿'));
    fixture.files.set('/workspace/.md-editor-write-orphan.tmp', new Uint8Array([1]));
    fixture.stat.mockResolvedValue({ mtime: new Date(1000), mode: 0o600, isFile: true, size: 6 });
    const storage = new TauriStorage('/workspace');
    await storage.write('a.md', new TextEncoder().encode('新稿'), { expectedMtimeMs: 1000 });
    expect(new TextDecoder().decode(fixture.files.get('/workspace/a.md'))).toBe('新稿');
    expect(fixture.writeOptions).toMatchObject({ createNew: true, mode: 0o600 });
    expect((await storage.listAll()).map((entry) => entry.path)).toEqual(['a.md']);
  });

  it('写临时文件期间出现新版本，拒绝替换并保留外部新稿', async () => {
    fixture.files.set('/workspace/a.md', new TextEncoder().encode('原稿'));
    let version = 1000;
    fixture.stat.mockImplementation(async () => ({ mtime: new Date(version) }));
    fixture.afterWrite = () => {
      version++;
      fixture.files.set('/workspace/a.md', new TextEncoder().encode('外部新稿'));
    };
    await expect(new TauriStorage('/workspace').write('a.md', new Uint8Array([1]), { expectedMtimeMs: 1000 }))
      .rejects.toBeInstanceOf(ExternalChangeError);
    expect(new TextDecoder().decode(fixture.files.get('/workspace/a.md'))).toBe('外部新稿');
    expect([...fixture.files.keys()]).toEqual(['/workspace/a.md']);
  });

  it('旧版本保存不能重建已删除文件或绕过 stat 权限错误', async () => {
    const storage = new TauriStorage('/workspace');
    await expect(storage.write('a.md', new Uint8Array([1]), { expectedMtimeMs: 1000 }))
      .rejects.toBeInstanceOf(ExternalChangeError);
    expect(fixture.files.has('/workspace/a.md')).toBe(false);
    fixture.files.set('/workspace/a.md', new Uint8Array([2]));
    fixture.stat.mockRejectedValue(new Error('权限不足'));
    await expect(storage.write('a.md', new Uint8Array([1]), { expectedMtimeMs: 1000 })).rejects.toThrow('权限不足');
    expect(fixture.files.get('/workspace/a.md')).toEqual(new Uint8Array([2]));
  });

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
