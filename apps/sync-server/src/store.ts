import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { InMemorySyncServer } from '@md/sync-core';

/**
 * 同步存储（v0）：文档语义全部委托 @md/sync-core 的 InMemorySyncServer
 * （与 tests/sync-scenarios 验证过的参考实现同源），本层只负责：
 * 设备与令牌（SYNC-01）、附件暂存与提交（SYNC-04）、JSON 文件持久化。
 * PostgreSQL + 对象存储属 M4 后续加固（计划书 6.1）。
 */

export interface DeviceRecord {
  deviceId: string;
  token: string;
  name: string;
  createdAt: number;
  revokedAt: number | null;
}

export interface AttachmentRecord {
  size: number;
  committedAt: number;
}

interface PersistedState {
  version: 1;
  devices: DeviceRecord[];
  server: ReturnType<InMemorySyncServer['serialize']>;
  attachments: Record<string, AttachmentRecord>;
}

export class HashMismatchError extends Error {
  constructor() {
    super('附件哈希校验失败');
    this.name = 'HashMismatchError';
  }
}

export class UnknownUploadTokenError extends Error {
  constructor() {
    super('上传会话不存在或已过期');
    this.name = 'UnknownUploadTokenError';
  }
}

export class UploadSizeExceededError extends Error {
  constructor(public readonly declaredSize: number) {
    super(`上传内容超过声明的体积（${declaredSize} 字节）`);
    this.name = 'UploadSizeExceededError';
  }
}

/** 单个附件的体积上限（字节）。附件以图片为主，256 MiB 足够宽裕，
 *  同时防止声明超大 size 后无界累积内存。 */
export const MAX_ATTACHMENT_BYTES = 256 * 1024 * 1024;

export class SyncStore {
  readonly server = new InMemorySyncServer();
  devices: DeviceRecord[] = [];
  attachments = new Map<string, AttachmentRecord>();
  private staged = new Map<string, { declaredHash: string; declaredSize: number; buf: Buffer }>();

  constructor(private readonly dataDir: string) {}

  get stateFile(): string {
    return join(this.dataDir, 'sync-state.json');
  }

  get attachmentsDir(): string {
    return join(this.dataDir, 'attachments');
  }

  async load(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    await mkdir(this.attachmentsDir, { recursive: true });
    let raw: string;
    try {
      raw = await readFile(this.stateFile, 'utf8');
    } catch {
      return; // 首次启动没有状态文件
    }
    try {
      const state = JSON.parse(raw) as PersistedState;
      this.devices = state.devices ?? [];
      this.attachments = new Map(Object.entries(state.attachments ?? {}));
      if (state.server) this.server.restoreSnapshot(state.server);
    } catch (err) {
      // 状态文件损坏：隔离留档并告警，绝不静默当作空状态——否则设备令牌、
      // 变更日志与附件索引全部丢失，客户端只会看到莫名的 401 和全量重推
      const quarantine = `${this.stateFile}.corrupt-${Date.now()}`;
      await rename(this.stateFile, quarantine).catch(() => undefined);
      console.error(
        `[sync-server] 状态文件损坏，已隔离到 ${quarantine}（可人工恢复设备令牌/变更日志）。` +
          `服务以空状态启动。原因：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async save(): Promise<void> {
    // 串行化 + 临时文件原子替换（CR07）：前序失败不得毒化队列——本次错误
    // 返回调用方，链路本身恢复，故障解除后下一次保存可成功
    const run = this.saving.catch(() => undefined).then(() => this.doSave());
    this.saving = run;
    await run;
  }

  private saving: Promise<void> = Promise.resolve();

  private async doSave(): Promise<void> {
    const state: PersistedState = {
      version: 1,
      devices: this.devices,
      server: this.server.serialize(),
      attachments: Object.fromEntries(this.attachments),
    };
    const tmp = `${this.stateFile}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
    await rename(tmp, this.stateFile);
  }

  // ---------- 设备（SYNC-01 最小版：令牌即身份；用户账号体系属后续） ----------

  registerDevice(name: string): { deviceId: string; token: string } {
    const record: DeviceRecord = {
      deviceId: randomBytes(8).toString('hex'),
      token: randomBytes(24).toString('hex'),
      name: name.slice(0, 100),
      createdAt: Date.now(),
      revokedAt: null,
    };
    this.devices.push(record);
    return { deviceId: record.deviceId, token: record.token };
  }

  authenticate(authorization: string | undefined): DeviceRecord | null {
    if (!authorization?.startsWith('Bearer ')) return null;
    const token = authorization.slice(7);
    return this.devices.find((d) => d.token === token && d.revokedAt === null) ?? null;
  }

  revoke(deviceId: string): boolean {
    const record = this.devices.find((d) => d.deviceId === deviceId && d.revokedAt === null);
    if (!record) return false;
    record.revokedAt = Date.now();
    return true;
  }

  // ---------- 附件（SYNC-04：init → 上传 → complete 哈希校验后提交） ----------

  beginAttachment(uploadToken: string, hash: string, size: number): void {
    this.staged.set(uploadToken, { declaredHash: hash, declaredSize: size, buf: Buffer.alloc(0) });
  }

  stageChunk(uploadToken: string, chunk: Buffer): number {
    const entry = this.staged.get(uploadToken);
    if (!entry) throw new UnknownUploadTokenError();
    if (entry.buf.length + chunk.length > entry.declaredSize) {
      this.staged.delete(uploadToken);
      throw new UploadSizeExceededError(entry.declaredSize);
    }
    entry.buf = Buffer.concat([entry.buf, chunk]);
    return entry.buf.length;
  }

  async completeAttachment(uploadToken: string): Promise<{ attachmentId: string; size: number }> {
    const entry = this.staged.get(uploadToken);
    if (!entry || entry.buf.length === 0) throw new UnknownUploadTokenError();
    const hash = createHash('sha256').update(entry.buf).digest('hex');
    if (hash !== entry.declaredHash || entry.buf.length !== entry.declaredSize) {
      this.staged.delete(uploadToken);
      throw new HashMismatchError();
    }
    await mkdir(this.attachmentsDir, { recursive: true });
    await writeFile(join(this.attachmentsDir, hash), entry.buf);
    this.attachments.set(hash, { size: entry.buf.length, committedAt: Date.now() });
    this.staged.delete(uploadToken);
    return { attachmentId: hash, size: entry.buf.length };
  }

  hasAttachment(hash: string): boolean {
    return this.attachments.has(hash);
  }

  /** 读取已提交的附件字节（下载路由用；hash 须先经 64 位十六进制校验）。 */
  async readAttachment(hash: string): Promise<Buffer> {
    return readFile(join(this.attachmentsDir, hash));
  }
}
