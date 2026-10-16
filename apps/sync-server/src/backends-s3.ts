import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { AttachmentBlobStore } from './backends.js';

/**
 * S3 兼容对象存储后端（P3，计划书 6.1）：附件字节的二进制层。
 * 走标准 S3 API——AWS S3、Cloudflare R2、MinIO 等任何兼容实现皆可
 * （SYNC_S3_ENDPOINT 配自建端点时自动启用 path-style 寻址）。
 */

export interface S3StoreConfig {
  bucket: string;
  /** 对象键前缀，默认 attachments/（桶内可与其他业务共存） */
  prefix?: string;
  region?: string;
  /** 自建/兼容端点（MinIO、R2 等）；设置后启用 path-style */
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
}

export class S3AttachmentStore implements AttachmentBlobStore {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
    private readonly prefix = 'attachments/',
  ) {}

  async ensure(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (err) {
      // 桶不存在则创建；其余错误（凭证、网络）必须上抛——静默降级会
      // 把附件写到不存在的存储，第一次 GC 后用户数据就没了
      const name = (err as { name?: string }).name;
      if (name === 'NotFound' || name === 'NoSuchBucket' || name === '404') {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
        return;
      }
      throw err;
    }
  }

  async put(hash: string, bytes: Uint8Array): Promise<void> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: this.prefix + hash, Body: bytes }),
    );
  }

  async get(hash: string): Promise<Uint8Array> {
    const out = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: this.prefix + hash }),
    );
    const body = out.Body;
    if (!body) throw new Error(`对象存储返回空响应体：${this.prefix + hash}`);
    return new Uint8Array(await body.transformToByteArray());
  }

  async delete(hash: string): Promise<void> {
    // S3 删除不存在的键本就成功，无需吞错；网络错误照常上抛（GC 记录已删、
    // 字节仍在的下轮会再试，失败方向安全）
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: this.prefix + hash }),
    );
  }
}

/** 生产装配：构建 S3 客户端与附件存储（仅配置 SYNC_S3_BUCKET 时调用）。 */
export async function createS3AttachmentStore(config: S3StoreConfig): Promise<S3AttachmentStore> {
  const client = new S3Client({
    region: config.region ?? 'us-east-1',
    ...(config.endpoint ? { endpoint: config.endpoint, forcePathStyle: true } : {}),
    ...(config.accessKeyId && config.secretAccessKey
      ? { credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey } }
      : {}),
  });
  // 前缀归一化为「目录」形态：用户配 attachments（无斜杠）时不得生成
  // attachments<hash> 这种与桶内其他对象粘连的键
  const prefix = config.prefix
    ? config.prefix.endsWith('/')
      ? config.prefix
      : `${config.prefix}/`
    : 'attachments/';
  return new S3AttachmentStore(client, config.bucket, prefix);
}
