import { mkdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type { SyncOperation } from '@md/sync-core';
import { SyncStore } from './store.js';

export interface BuildServerOptions {
  /** 数据目录（状态 JSON + 附件文件）；默认 ./data 或 SYNC_DATA_DIR */
  dataDir?: string;
  logger?: boolean;
}

/** 免鉴权路由前缀 */
const PUBLIC_ROUTES = ['/v1/health', '/v1/devices/register'];

/**
 * 同步服务应用工厂（计划书 6.2 接口草案的实现）。
 * - 文档语义由 sync-core 参考实现保证：operationId 幂等、baseRevision 事务核对、
 *   删除墓碑、服务器游标；不接受“最后时间戳覆盖”；
 * - 认证：设备令牌 Bearer（SYNC-01 最小版；账号体系/限流/审计完善属后续加固，
 *   已在 apps/sync-server/README.md 记录）。
 */
export async function buildServer(options: BuildServerOptions = {}): Promise<FastifyInstance> {
  const dataDir = options.dataDir ?? process.env.SYNC_DATA_DIR ?? join(process.cwd(), 'data');
  await mkdir(dataDir, { recursive: true });
  const store = new SyncStore(dataDir);
  await store.load();

  const app = Fastify({ logger: options.logger ?? false });

  // 附件上传为二进制体
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  // 统一鉴权（公共路由除外）；设备归因写入请求上下文
  app.addHook('onRequest', async (request, reply) => {
    const url = request.routeOptions?.url ?? request.url.split('?')[0] ?? '';
    if (PUBLIC_ROUTES.some((p) => url === p)) return;
    const device = store.authenticate(request.headers.authorization);
    if (!device) {
      await reply.code(401).send({ code: 'AUTH_REQUIRED', message: '缺少或无效的设备令牌' });
      return;
    }
    (request as unknown as { device: { deviceId: string } }).device = device;
  });

  app.get('/v1/health', async () => ({ ok: true }));

  app.post('/v1/devices/register', async (request) => {
    const body = (request.body ?? {}) as { name?: string };
    const device = store.registerDevice(typeof body.name === 'string' ? body.name : '未命名设备');
    await store.save();
    return { deviceId: device.deviceId, token: device.token };
  });

  app.post('/v1/devices/:deviceId/revoke', async (request, reply) => {
    const { deviceId } = request.params as { deviceId: string };
    const ok = store.revoke(deviceId);
    if (!ok) {
      await reply.code(404).send({ code: 'DEVICE_NOT_FOUND', message: '设备不存在或已撤销' });
      return;
    }
    await store.save();
    return { ok: true };
  });

  app.post('/v1/sync/operations', async (request, reply) => {
    const body = request.body as Partial<SyncOperation> & { deviceId?: string };
    if (
      typeof body.operationId !== 'string' ||
      typeof body.documentId !== 'string' ||
      typeof body.baseRevision !== 'number' ||
      typeof body.type !== 'string'
    ) {
      await reply.code(400).send({ code: 'BAD_REQUEST', message: '缺少 operationId/documentId/baseRevision/type' });
      return;
    }
    const device = (request as unknown as { device: { deviceId: string } }).device;
    const result = store.server.applyOperation(body as SyncOperation, {
      deviceId: typeof body.deviceId === 'string' ? body.deviceId : device.deviceId,
    });
    if (result.status === 'rejected') {
      await reply.code(422).send({ code: 'OP_REJECTED', ...result });
      return;
    }
    await store.save();
    return result;
  });

  app.get('/v1/sync/changes', async (request) => {
    const query = request.query as { cursor?: string; limit?: string };
    const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '100', 10) || 100, 1), 500);
    return store.server.listChanges(query.cursor ?? '0', limit);
  });

  app.get('/v1/documents/:documentId/revisions', async (request) => {
    const { documentId } = request.params as { documentId: string };
    const page = store.server.listChanges('0', Number.MAX_SAFE_INTEGER);
    return {
      documentId,
      revisions: page.changes.filter((c) => c.documentId === documentId),
    };
  });

  app.post('/v1/attachments/init', async (request, reply) => {
    const body = request.body as { hash?: string; size?: number };
    const hash = body.hash ?? '';
    if (!/^[0-9a-f]{64}$/.test(hash) || typeof body.size !== 'number' || body.size <= 0) {
      await reply.code(400).send({ code: 'BAD_REQUEST', message: '需要 64 位十六进制哈希与正数 size' });
      return;
    }
    if (store.hasAttachment(hash)) {
      return { uploadToken: '', deduplicated: true, attachmentId: hash };
    }
    const uploadToken = randomBytes(16).toString('hex');
    store.beginAttachment(uploadToken, hash, body.size);
    return { uploadToken, deduplicated: false };
  });

  app.put('/v1/attachments/:uploadToken', async (request, reply) => {
    const { uploadToken } = request.params as { uploadToken: string };
    try {
      const received = store.stageChunk(uploadToken, request.body as Buffer);
      return { received };
    } catch {
      await reply.code(404).send({ code: 'UNKNOWN_UPLOAD', message: '上传会话不存在' });
    }
  });

  app.post('/v1/attachments/complete', async (request, reply) => {
    const body = request.body as { uploadToken?: string };
    if (typeof body.uploadToken !== 'string') {
      await reply.code(400).send({ code: 'BAD_REQUEST', message: '缺少 uploadToken' });
      return;
    }
    try {
      const result = await store.completeAttachment(body.uploadToken);
      await store.save();
      return result;
    } catch (err) {
      if (err instanceof Error && err.name === 'HashMismatchError') {
        await reply.code(400).send({ code: 'HASH_MISMATCH', message: err.message });
        return;
      }
      await reply.code(404).send({ code: 'UNKNOWN_UPLOAD', message: '上传会话不存在' });
    }
  });

  return app;
}
