import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import s3rverPkg from 's3rver';
import { createS3AttachmentStore, S3AttachmentStore } from '../src/backends-s3.js';
import { SyncStore } from '../src/store.js';

/** S3 附件后端联调：s3rver 是进程内真实 S3 API 实现（HTTP + 签名 + 桶语义），
 *  客户端走与生产完全相同的 @aws-sdk/client-s3 代码路径。 */

const S3rver = s3rverPkg as unknown as new (opts: Record<string, unknown>) => {
  run(): Promise<{ port: number }>;
  close(): Promise<void>;
};

const BUCKET = 'md-attachments';

let s3: InstanceType<typeof S3rver> | undefined;
let s3Port = 0;
let dir = '';
let store: S3AttachmentStore | undefined;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 's3rver-data-'));
  s3 = new S3rver({ port: 0, address: '127.0.0.1', silent: true, directory: dir });
  const instance = await s3.run();
  s3Port = instance.port;
  store = await createS3AttachmentStore({
    bucket: BUCKET,
    endpoint: `http://127.0.0.1:${instance.port}`,
    region: 'us-east-1',
    // s3rver v3.7 硬编码唯一凭证对（lib/models/account.js）
    accessKeyId: 'S3RVER',
    secretAccessKey: 'S3RVER',
  });
});

afterAll(async () => {
  await s3?.close();
  await rm(dir, { recursive: true, force: true });
});

describe('S3AttachmentStore（s3rver 真实 S3 API）', () => {
  it('ensure：桶不存在时创建，且幂等', async () => {
    await store!.ensure();
    await store!.ensure(); // 桶已存在后再次 HeadBucket 应直接通过
  });

  it('put/get 往返二进制字节一致', async () => {
    const bytes = randomBytes(1024); // 含 >127 字节，排除编码层串改
    const hash = createHash('sha256').update(bytes).digest('hex');
    await store!.put(hash, bytes);
    const loaded = await store!.get(hash);
    expect(Buffer.from(loaded).equals(bytes)).toBe(true);
  });

  it('前缀归一化：无尾斜杠的配置也生成 attachments/ 目录形态的键', async () => {
    const prefixed = await createS3AttachmentStore({
      bucket: BUCKET,
      endpoint: `http://127.0.0.1:${s3Port}`,
      accessKeyId: 'S3RVER',
      secretAccessKey: 'S3RVER',
      prefix: 'att', // 无尾斜杠
    });
    const bytes = randomBytes(4);
    const hash = createHash('sha256').update(bytes).digest('hex');
    await prefixed.put(hash, bytes);
    // 对象键必须是 att/<hash>：s3rver 把内容落为 <key>._S3rver_object
    await expect(readFile(join(dir, BUCKET, 'att', `${hash}._S3rver_object`))).resolves.toEqual(
      bytes,
    );
  });

  it('get 不存在的对象 → 拒绝', async () => {
    await expect(store!.get('ff'.repeat(32))).rejects.toThrow();
  });

  it('delete 幂等：删除不存在键静默成功', async () => {
    const bytes = randomBytes(16);
    const hash = createHash('sha256').update(bytes).digest('hex');
    await store!.put(hash, bytes);
    await store!.delete(hash);
    await store!.delete(hash); // 二次删除不得报错
    await expect(store!.get(hash)).rejects.toThrow();
  });

  it('SyncStore 集成：附件提交后可读，GC 后字节被清理', async () => {
    const bytes = randomBytes(2048);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const dataDir = await mkdtemp(join(tmpdir(), 'sync-s3-'));
    try {
      const sync = new SyncStore(dataDir, { blobs: store });
      sync.beginAttachment('tok-1', hash, bytes.length);
      expect(sync.stageChunk('tok-1', bytes)).toBe(bytes.length);
      const { attachmentId, size } = await sync.completeAttachment('tok-1');
      expect(attachmentId).toBe(hash);
      expect(size).toBe(bytes.length);
      expect(Buffer.from(await sync.readAttachment(hash)).equals(bytes)).toBe(true);

      // 无任何引用 + 宽限期 0 → GC 删除记录与字节
      const gc = await sync.gcAttachments({ graceMs: 0 });
      expect(gc.deleted).toEqual([hash]);
      await expect(sync.readAttachment(hash)).rejects.toThrow();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
