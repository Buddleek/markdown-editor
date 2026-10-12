import { appDataDir, join } from '@tauri-apps/api/path';
import * as dialog from '@tauri-apps/plugin-dialog';
import * as fs from '@tauri-apps/plugin-fs';
import {
  type MetadataStore,
  type StatInfo,
  type StorageEvent,
  type StorageProvider,
  type Unsubscribe,
  type WorkspaceBootstrap,
} from '@md/storage-contracts';

/**
 * Tauri 桌面适配（Windows/macOS/Linux）。
 *
 * 约束与已知事项（对应计划书 5.1/9.3，详见 ADR-0002）：
 * - 用户通过系统目录选择器显式授权工作区根目录；能力配置（capabilities）
 *   将 fs 权限限定在 $HOME/**，Rust 侧校验路径归属；
 * - 写入策略当前为 truncate-write。同目录临时文件 + 原子替换需按目标
 *   文件系统逐平台验证（Windows rename 语义不同），属 M2 故障注入范围；
 * - watch 使用 notify 递归监听，事件仅作为“重新检查”信号。
 */
export class TauriStorage implements StorageProvider {
  readonly kind = 'native' as const;
  readonly displayName: string;

  /** 递归遍历上限：防止误选巨型目录导致卡死（MVP 保护）。 */
  private static readonly MAX_ENTRIES = 5000;
  private static readonly SKIP_DIRS = new Set(['.git', 'node_modules', '.md-editor-cache']);

  constructor(private readonly root: string) {
    this.displayName = root;
  }

  private abs(path: string): string {
    return path ? `${this.root}/${path}` : this.root;
  }

  async init(): Promise<void> {
    if (!(await fs.exists(this.root))) {
      throw new Error(`工作区目录不存在：${this.root}`);
    }
  }

  private async walk(dir: string, out: StatInfo[], budget: { left: number }): Promise<void> {
    const entries = await fs.readDir(this.abs(dir));
    for (const entry of entries) {
      if (budget.left <= 0) return;
      budget.left -= 1;
      const rel = dir ? `${dir}/${entry.name}` : (entry.name ?? '');
      if (entry.isDirectory) {
        out.push({ path: rel, kind: 'dir' });
        if (!TauriStorage.SKIP_DIRS.has(entry.name)) {
          await this.walk(rel, out, budget);
        }
      } else {
        let size: number | undefined;
        try {
          const meta = await fs.stat(this.abs(rel));
          size = meta.isFile ? meta.size : undefined;
        } catch {
          size = undefined;
        }
        out.push({ path: rel, kind: 'file', size });
      }
    }
  }

  async list(): Promise<StatInfo[]> {
    const out: StatInfo[] = [];
    await this.walk('', out, { left: TauriStorage.MAX_ENTRIES });
    return out;
  }

  async read(path: string): Promise<Uint8Array> {
    return fs.readFile(this.abs(path));
  }

  async write(path: string, bytes: Uint8Array): Promise<{ mtimeMs: number; size: number }> {
    const target = this.abs(path);
    const dir = target.slice(0, target.lastIndexOf('/'));
    if (dir && !(await fs.exists(dir))) {
      await fs.mkdir(dir, { recursive: true });
    }
    await fs.writeFile(target, bytes);
    const meta = await fs.stat(target);
    return { mtimeMs: meta.mtime?.getTime?.() ?? Date.now(), size: bytes.byteLength };
  }

  async rename(from: string, to: string): Promise<void> {
    const target = this.abs(to);
    const dir = target.slice(0, target.lastIndexOf('/'));
    if (dir && !(await fs.exists(dir))) {
      await fs.mkdir(dir, { recursive: true });
    }
    await fs.rename(this.abs(from), target);
  }

  async remove(path: string, opts?: { recursive?: boolean }): Promise<void> {
    await fs.remove(this.abs(path), { recursive: opts?.recursive ?? false });
  }

  watch(onEvent: (events: StorageEvent[]) => void): Unsubscribe {
    const stop = fs.watch(
      this.root,
      (event) => {
        const payload = event.paths?.[0]?.replace(/\\/g, '/').slice(this.root.length + 1);
        if (!payload) return;
        // notify 的事件类型是 'any' | {create|modify|remove|access} 判别联合；
        // 只作为“重新检查”信号使用，粗分三类即可（计划书 5.2）
        const kind = event.type;
        const type: StorageEvent['type'] =
          typeof kind === 'object' && 'create' in kind
            ? 'created'
            : typeof kind === 'object' && 'remove' in kind
              ? 'removed'
              : 'modified';
        onEvent([{ type, path: payload }]);
      },
      { recursive: true },
    );
    return () => void Promise.resolve(stop).then((fn) => fn()).catch(() => undefined);
  }
}

/** 应用私有元数据：appDataDir 下的单个 JSON 文件（历史/回收站/最近文档）。 */
export class TauriMetadata implements MetadataStore {
  private cache = new Map<string, unknown>();
  private loaded = false;
  private file = '';

  private async ensure(): Promise<void> {
    if (this.loaded) return;
    this.file = await join(await appDataDir(), 'workspace-meta.json');
    try {
      const raw = await fs.readFile(this.file);
      const parsed = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) this.cache.set(k, v);
    } catch {
      // 首次运行没有元数据文件
    }
    this.loaded = true;
  }

  private async flush(): Promise<void> {
    await this.ensure();
    const obj = Object.fromEntries(this.cache);
    await fs.writeFile(this.file, new TextEncoder().encode(JSON.stringify(obj)));
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    await this.ensure();
    return this.cache.get(key) as T | undefined;
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.ensure();
    this.cache.set(key, value);
    await this.flush();
  }

  async delete(key: string): Promise<void> {
    await this.ensure();
    this.cache.delete(key);
    await this.flush();
  }

  async keys(prefix?: string): Promise<string[]> {
    await this.ensure();
    const all = [...this.cache.keys()];
    return prefix ? all.filter((k) => k.startsWith(prefix)) : all;
  }
}

export class WorkspaceCancelledError extends Error {
  constructor() {
    super('用户取消了工作区目录选择');
    this.name = 'WorkspaceCancelledError';
  }
}

/** 打开系统目录选择器并创建工作区。用户取消时抛出 WorkspaceCancelledError。 */
export async function createNativeWorkspace(): Promise<WorkspaceBootstrap> {
  const selected = await dialog.open({ directory: true, multiple: false, title: '选择 Markdown 工作区目录' });
  if (typeof selected !== 'string' || selected === '') throw new WorkspaceCancelledError();
  return createNativeWorkspaceAt(selected);
}

export function createNativeWorkspaceAt(root: string): WorkspaceBootstrap {
  const storage = new TauriStorage(root.replace(/\\/g, '/'));
  return { storage, metadata: new TauriMetadata() };
}
