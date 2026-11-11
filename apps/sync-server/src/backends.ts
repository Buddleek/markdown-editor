import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DeviceRecord, AttachmentRecord } from './store.js';
import type { SyncServerSnapshot } from '@md/sync-core';

/**
 * 存储抽象（P3，计划书 6.1「PostgreSQL + 对象存储」的接缝）：
 * - SyncStateBackend：服务器状态（设备 + 变更日志 + 附件索引）的持久化；
 * - AttachmentBlobStore：附件字节的二进制存储（本地文件 / 对象存储）。
 * 当前随服务器提供本地文件实现（JSON 原子写 + 附件目录）；替换为
 * PostgreSQL / S3 时实现同接口即可，SyncStore 的协议语义不变。
 */

export interface PersistedStateJson {
  version: 1;
  devices: DeviceRecord[];
  server: SyncServerSnapshot;
  attachments: Record<string, AttachmentRecord>;
}

export interface SyncStateBackend {
  /** 幂等的准备步骤（建表/迁移）；SyncStore.load() 前调用。 */
  ensure?(): Promise<void>;
  /** 无状态文件时返回 null；文件损坏时实现方隔离留档并以 null 返回。 */
  load(): Promise<PersistedStateJson | null>;
  /** 单次调用原子（实现方保证：临时文件 + 原子替换 / 事务）。串行化由 SyncStore 负责。 */
  save(state: PersistedStateJson): Promise<void>;
}

export interface AttachmentBlobStore {
  ensure?(): Promise<void>;
  put(hash: string, bytes: Uint8Array): Promise<void>;
  get(hash: string): Promise<Uint8Array>;
  /** 文件不存在时静默成功（GC 语义：记录与字节的最终一致）。 */
  delete(hash: string): Promise<void>;
}

// ---------- 本地文件实现（默认） ----------

export class FileStateBackend implements SyncStateBackend {
  readonly stateFile: string;

  constructor(private readonly dataDir: string) {
    this.stateFile = join(dataDir, 'sync-state.json');
  }

  async ensure(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
  }

  async load(): Promise<PersistedStateJson | null> {
    await mkdir(this.dataDir, { recursive: true });
    let raw: string;
    try {
      raw = await readFile(this.stateFile, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      // 权限或磁盘故障不能被当成首次启动，否则后续保存可能覆盖已有状态。
      throw err;
    }
    try {
      return JSON.parse(raw) as PersistedStateJson;
    } catch (err) {
      // 状态文件损坏：隔离留档并告警，绝不静默当作空状态——否则设备令牌、
      // 变更日志与附件索引全部丢失，客户端只会看到莫名的 401 和全量重推
      const quarantine = `${this.stateFile}.corrupt-${Date.now()}`;
      await rename(this.stateFile, quarantine).catch(() => undefined);
      console.error(
        `[sync-server] 状态文件损坏，已隔离到 ${quarantine}（可人工恢复设备令牌/变更日志）。` +
          `服务以空状态启动。原因：${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  async save(state: PersistedStateJson): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    const tmp = `${this.stateFile}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
    await rename(tmp, this.stateFile);
  }
}

export class FileAttachmentStore implements AttachmentBlobStore {
  readonly dir: string;

  constructor(private readonly dataDir: string) {
    this.dir = join(dataDir, 'attachments');
  }

  async ensure(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  async put(hash: string, bytes: Uint8Array): Promise<void> {
    await this.ensure();
    const target = join(this.dir, hash);
    const tmp = `${target}.tmp-${randomUUID()}`;
    try {
      await writeFile(tmp, bytes, { flag: 'wx' });
      await rename(tmp, target);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  async get(hash: string): Promise<Uint8Array> {
    return readFile(join(this.dir, hash));
  }

  async delete(hash: string): Promise<void> {
    try {
      await unlink(join(this.dir, hash));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
}
