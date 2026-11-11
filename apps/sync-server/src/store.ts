import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { ATTACHMENT_REF_PREFIX, InMemorySyncServer, type OpResult, type SyncOperation } from '@md/sync-core';
import { FileAttachmentStore, FileStateBackend, type AttachmentBlobStore, type SyncStateBackend } from './backends.js';

/**
 * 同步存储：文档语义全部委托 @md/sync-core 的 InMemorySyncServer
 * （与 tests/sync-scenarios 验证过的参考实现同源），本层只负责：
 * 设备与令牌（SYNC-01）、附件暂存与提交（SYNC-04）、状态持久化与附件字节
 * 的落点（默认本地文件；PostgreSQL/对象存储经 backends 接口替换，计划书 6.1）。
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

/** 上传会话过期时间：init 后迟迟不上传/不 complete 的会话按时回收，
 *  防止已鉴权客户端反复 init 累积暂存缓冲（单个可达 256 MiB）。 */
const STAGED_TTL_MS = 60 * 60 * 1000;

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
  /** 附件 GC 宽限期：提交后未立即被文档引用（上传→推送之间有窗口），
   *  宽限期内的孤儿不清理。默认 24 小时；测试可注入更小值。 */
  gcGraceMs = 24 * 60 * 60 * 1000;
  private staged = new Map<string, { declaredHash: string; declaredSize: number; chunks: Buffer[]; received: number; createdAt: number }>();
  private readonly stateBackend: SyncStateBackend;
  readonly blobs: AttachmentBlobStore;

  constructor(
    private readonly dataDir: string,
    backends: { state?: SyncStateBackend; blobs?: AttachmentBlobStore } = {},
  ) {
    this.stateBackend = backends.state ?? new FileStateBackend(dataDir);
    this.blobs = backends.blobs ?? new FileAttachmentStore(dataDir);
  }

  get stateFile(): string {
    return join(this.dataDir, 'sync-state.json');
  }

  get attachmentsDir(): string {
    return join(this.dataDir, 'attachments');
  }

  async load(): Promise<void> {
    await this.blobs.ensure?.();
    await this.stateBackend.ensure?.();
    const state = await this.stateBackend.load();
    if (!state) return;
    this.devices = (state.devices ?? []).map((device) => ({ ...device }));
    this.attachments = new Map(Object.entries(state.attachments ?? {}).map(([hash, record]) => [hash, { ...record }]));
    if (state.server) this.server.restoreSnapshot(state.server);
  }

  async save(): Promise<void> {
    // 串行化（CR07）：前序失败不得毒化队列——本次错误返回调用方，链路本身
    // 恢复，故障解除后下一次保存可成功。原子性由 state backend 保证。
    const run = this.saving.catch(() => undefined).then(() => this.doSave());
    this.saving = run;
    await run;
  }

  private saving: Promise<void> = Promise.resolve();
  private attachmentMutation: Promise<unknown> = Promise.resolve();

  private async mutateAttachments<T>(action: () => Promise<T>): Promise<T> {
    const run = this.attachmentMutation.catch(() => undefined).then(action);
    this.attachmentMutation = run;
    return run;
  }

  private async doSave(): Promise<void> {
    const state: PersistedState = {
      version: 1,
      devices: this.devices.map((device) => ({ ...device })),
      server: this.server.serialize(),
      attachments: Object.fromEntries([...this.attachments].map(([hash, record]) => [hash, { ...record }])),
    };
    await this.stateBackend.save(state);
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

  /** 引用确认与操作提交均同步执行，不能接受尚未提交或正在回收的附件。 */
  applyOperation(op: SyncOperation, meta?: { deviceId?: string }): OpResult {
    return this.server.applyOperation(op, { ...meta, hasAttachment: (hash) => this.hasAttachment(hash) });
  }

  beginAttachment(uploadToken: string, hash: string, size: number): void {
    // 顺手清扫过期会话：init 后 1 小时内未完成的上传视为放弃，
    // 其暂存缓冲（可达声明上限）不能无限占用内存
    const now = Date.now();
    for (const [token, entry] of this.staged) {
      if (now - entry.createdAt > STAGED_TTL_MS) this.staged.delete(token);
    }
    this.staged.set(uploadToken, { declaredHash: hash, declaredSize: size, chunks: [], received: 0, createdAt: now });
  }

  stageChunk(uploadToken: string, chunk: Buffer): number {
    const entry = this.staged.get(uploadToken);
    if (!entry) throw new UnknownUploadTokenError();
    if (entry.received + chunk.length > entry.declaredSize) {
      this.staged.delete(uploadToken);
      throw new UploadSizeExceededError(entry.declaredSize);
    }
    entry.chunks.push(Buffer.from(chunk));
    entry.received += chunk.length;
    return entry.received;
  }

  async completeAttachment(uploadToken: string): Promise<{ attachmentId: string; size: number }> {
    return this.mutateAttachments(async () => {
      const entry = this.staged.get(uploadToken);
      if (!entry || entry.received === 0) throw new UnknownUploadTokenError();
      const bytes = Buffer.concat(entry.chunks, entry.received);
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (hash !== entry.declaredHash || bytes.length !== entry.declaredSize) {
        this.staged.delete(uploadToken);
        throw new HashMismatchError();
      }
      await this.blobs.put(hash, bytes);
      this.attachments.set(hash, { size: bytes.length, committedAt: Date.now() });
      this.staged.delete(uploadToken);
      return { attachmentId: hash, size: bytes.length };
    });
  }

  hasAttachment(hash: string): boolean {
    return this.attachments.has(hash);
  }

  /** 读取已提交的附件字节（下载路由用；hash 须先经 64 位十六进制校验）。 */
  async readAttachment(hash: string): Promise<Uint8Array> {
    return this.blobs.get(hash);
  }

  // ---------- 附件 GC（P3）：清理不再被任何存活文档引用的附件 ----------

  /**
   * 引用集 = 存活文档 + 尚可被拉取的历史日志。只看当前文档会让离线客户端
   * 拉取旧 upsert 时下载到已回收的附件、永远无法推进游标。日志压缩后旧引用
   * 随之消失，下一次 GC 才能释放这些字节。正文里恰好出现该
   * 前缀的概率极低，且只会导致「多保留」而非误删——GC 的失败方向必须安全。
   */
  private referencedAttachmentHashes(): Set<string> {
    const referenced = new Set<string>();
    const pattern = new RegExp(`${ATTACHMENT_REF_PREFIX}([0-9a-f]{64})`, 'g');
    const snapshot = this.server.serialize();
    for (const [, content] of snapshot.contents) {
      for (const match of content.matchAll(pattern)) {
        referenced.add(match[1]!);
      }
    }
    for (const change of snapshot.log) {
      if (change.attachmentHash) referenced.add(change.attachmentHash);
    }
    return referenced;
  }

  /**
   * 清理孤儿附件（记录 + 磁盘文件）。孤儿 = 不在引用集且提交时间早于宽限期
   * （宽限期覆盖「上传完成 → 引用操作推送」之间的窗口）。文件缺失按已删除
   * 处理（记录仍清除）；调用方负责在删除非空时 save()。
   */
  async gcAttachments(options: { graceMs?: number } = {}): Promise<{
    scanned: number;
    deleted: string[];
    kept: number;
    errors: Array<{ hash: string; message: string }>;
  }> {
    return this.mutateAttachments(async () => {
      const graceMs = options.graceMs ?? this.gcGraceMs;
      const cutoff = Date.now() - graceMs;
      const candidates = [...this.attachments];
      const deleted: string[] = [];
      const errors: Array<{ hash: string; message: string }> = [];
      for (const [hash, record] of candidates) {
        // 删除上一份附件时可能收到新的引用操作，逐项重新检查。
        if (record.committedAt > cutoff || this.referencedAttachmentHashes().has(hash)) continue;
        // 先阻止新引用；complete 与 GC 串行，不能在删除进行中重写同一 blob。
        this.attachments.delete(hash);
        try {
          await this.blobs.delete(hash);
          deleted.push(hash);
        } catch (err) {
          this.attachments.set(hash, record);
          errors.push({ hash, message: err instanceof Error ? err.message : String(err) });
        }
      }
      return { scanned: candidates.length, deleted, kept: candidates.length - deleted.length, errors };
    });
  }
}
