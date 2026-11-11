import { mkdir } from 'node:fs/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import type { SyncOperation } from '@md/sync-core';
import { MAX_ATTACHMENT_BYTES, SyncStore } from './store.js';
import { resolveBackendsFromEnv } from './backends-env.js';

export interface BuildServerOptions {
  /** 数据目录（状态 JSON + 附件文件）；默认 ./data 或 SYNC_DATA_DIR */
  dataDir?: string;
  logger?: boolean;
  /** 管理令牌（Bearer）：未设置时 /v1/admin/* 全部禁用。默认 SYNC_ADMIN_TOKEN */
  adminToken?: string;
  /** 注册邀请码：设置后注册必须携带匹配的 inviteCode。默认 SYNC_INVITE_CODE */
  inviteCode?: string;
}

/** 免鉴权路由前缀 */
const PUBLIC_ROUTES = ['/v1/health', '/v1/devices/register'];
/** 管理路由前缀：用管理令牌鉴权（与设备令牌互不通用） */
const ADMIN_PREFIX = '/v1/admin/';
/** 变更日志自动压缩阈值（P3）：超过即收敛到保留窗口（合成快照保证慢客户端可重建） */
const AUTO_COMPACT_LOG_ENTRIES = 20_000;

/** 常数时间字符串比较（哈希后比较，规避长度泄露）。 */
function tokensEqual(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest();
  const db = createHash('sha256').update(b).digest();
  return timingSafeEqual(da, db);
}

/**
 * 同步服务应用工厂（计划书 6.2 接口草案的实现）。
 * - 文档语义由 sync-core 参考实现保证：operationId 幂等、baseRevision 事务核对、
 *   删除墓碑、服务器游标；不接受“最后时间戳覆盖”；
 * - 认证：设备令牌 Bearer（SYNC-01 最小版；账号体系/限流/审计完善属后续加固，
 *   已在 apps/sync-server/README.md 记录）。
 */
export async function buildServer(options: BuildServerOptions = {}): Promise<FastifyInstance> {
  const dataDir = options.dataDir ?? process.env.SYNC_DATA_DIR ?? join(process.cwd(), 'data');
  const adminToken = options.adminToken ?? process.env.SYNC_ADMIN_TOKEN ?? '';
  const inviteCode = options.inviteCode ?? process.env.SYNC_INVITE_CODE ?? '';
  await mkdir(dataDir, { recursive: true });
  const backends = await resolveBackendsFromEnv();
  const store = new SyncStore(dataDir, backends);
  try {
    await store.load();
  } catch (err) {
    // 外部后端（PG/S3）不可达时把驱动原始报错翻译成可操作的提示，
    // 否则运维看到的是一屏连接池堆栈而不是「检查 SYNC_DB_URL」
    if (backends.label === 'file') throw err;
    throw new Error(
      `存储后端（${backends.label}）初始化失败，请检查 SYNC_DB_URL / SYNC_S3_* 配置：` +
        (err instanceof Error ? err.message : String(err)),
      { cause: err },
    );
  }

  const app = Fastify({ logger: options.logger ?? false });
  app.log.info({ storage: backends.label }, '同步存储后端');
  // 优雅停机时释放外部资源（PG 连接池等）
  app.addHook('onClose', async () => {
    await backends.dispose?.();
  });
  // 供测试与运维内省触达存储层（GC 宽限期调整、状态检查）
  app.decorate('store', store);

  // CORS：Web 应用与同步服务器是不同源部署（用户自建服务器，地址任意），
  // 浏览器 fetch 缺少 CORS 头会直接失败。origin 反射请求源；带 Authorization
  // 的请求与附件上传需放行预检（Access-Control-Allow-Headers/Methods 由默认配置覆盖）。
  await app.register(cors, { origin: true, methods: ['GET', 'HEAD', 'POST', 'PUT'] });

  // 附件上传为二进制体
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  // 统一鉴权（公共路由除外）；管理路由用管理令牌，其余用设备令牌。
  // 设备归因写入请求上下文。
  app.addHook('onRequest', async (request, reply) => {
    const url = request.routeOptions?.url ?? request.url.split('?')[0] ?? '';
    if (PUBLIC_ROUTES.some((p) => url === p)) return;
    if (url.startsWith(ADMIN_PREFIX)) {
      if (!adminToken) {
        await reply.code(503).send({ code: 'ADMIN_DISABLED', message: '服务器未配置管理令牌（SYNC_ADMIN_TOKEN）' });
        return;
      }
      const provided = request.headers.authorization?.startsWith('Bearer ')
        ? request.headers.authorization.slice(7)
        : '';
      if (!provided || !tokensEqual(provided, adminToken)) {
        await reply.code(403).send({ code: 'ADMIN_REQUIRED', message: '需要有效的管理令牌' });
        return;
      }
      return;
    }
    const device = store.authenticate(request.headers.authorization);
    if (!device) {
      await reply.code(401).send({ code: 'AUTH_REQUIRED', message: '缺少或无效的设备令牌' });
      return;
    }
    (request as unknown as { device: { deviceId: string } }).device = device;
  });

  app.get('/v1/health', async () => ({ ok: true }));

  // 注册端点限流（防滥用放大）：端点免鉴权且 CORS 全开，任意网页可调用，
  // 每次注册还会触发整份状态 JSON 重写——按 IP 限制频次。
  const registerWindowMs = 5 * 60_000;
  const registerMax = 10;
  const registerHits = new Map<string, { count: number; windowStart: number }>();

  app.post('/v1/devices/register', async (request, reply) => {
    const now = Date.now();
    // 过期窗口顺手清扫：公网部署下来源 IP 无界，Map 只保留活跃窗口内的条目
    if (registerHits.size > 0) {
      for (const [ip, hit] of registerHits) {
        if (now - hit.windowStart >= registerWindowMs) registerHits.delete(ip);
      }
    }
    const key = request.ip ?? 'unknown';
    const hit = registerHits.get(key);
    if (!hit || now - hit.windowStart >= registerWindowMs) {
      registerHits.set(key, { count: 1, windowStart: now });
    } else {
      hit.count += 1;
      if (hit.count > registerMax) {
        await reply.code(429).send({ code: 'RATE_LIMITED', message: '注册过于频繁，请稍后再试' });
        return;
      }
    }
    const body = (request.body ?? {}) as { name?: string; inviteCode?: string };
    // 邀请码（P3）：服务器配置后注册必须携带匹配值，把「任意网页可调用的
    // 免鉴权端点」收紧为「知道邀请码的人」。校验走常数时间比较。
    if (inviteCode) {
      const provided = typeof body.inviteCode === 'string' ? body.inviteCode : '';
      if (!provided || !tokensEqual(provided, inviteCode)) {
        await reply.code(403).send({ code: 'INVITE_REQUIRED', message: '需要有效的邀请码才能注册设备' });
        return;
      }
    }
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
    const body = (request.body ?? {}) as Partial<SyncOperation> & { deviceId?: string };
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
    // 归因只信鉴权令牌：若采信请求体 deviceId，设备 B 可把变更伪冒成 A 的，
    // A 拉取时按“自己的回声”跳过——这些变更将对 A 永久不可见
    const result = store.applyOperation(body as SyncOperation, { deviceId: device.deviceId });
    if (result.status === 'rejected') {
      await reply.code(422).send({ code: 'OP_REJECTED', ...result });
      return;
    }
    // 删除后顺手 GC（P3）：墓碑文档的附件引用随 contents 移除，宽限期外的
    // 孤儿附件得以清理。GC 失败不阻塞操作本身。
    if (body.type === 'delete' && result.status === 'applied') {
      try {
        const gc = await store.gcAttachments();
        if (gc.errors.length > 0) request.log.warn({ errors: gc.errors }, '部分附件 GC 失败，将重试');
      } catch (err) {
        request.log.warn({ err }, '附件 GC 失败（不影响本次操作）');
      }
    }
    await store.save();
    // 日志压缩（P3）：超过阈值即收敛（合成快照保证游标落后的客户端可重建）。
    // 放在 save 之后：压缩产生的 logOffset 变化由本次保存落盘。
    if (store.server.logLength() >= AUTO_COMPACT_LOG_ENTRIES) {
      try {
        const compaction = store.server.compactLog();
        if (compaction.trimmed > 0) await store.save();
      } catch (err) {
        request.log.warn({ err }, '日志压缩失败（不影响本次操作）');
      }
    }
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
    const body = (request.body ?? {}) as { hash?: string; size?: number };
    const hash = body.hash ?? '';
    if (!/^[0-9a-f]{64}$/.test(hash) || typeof body.size !== 'number' || !Number.isSafeInteger(body.size) || body.size <= 0) {
      await reply.code(400).send({ code: 'BAD_REQUEST', message: '需要 64 位十六进制哈希与正数 size' });
      return;
    }
    if (body.size > MAX_ATTACHMENT_BYTES) {
      await reply.code(400).send({ code: 'ATTACHMENT_TOO_LARGE', message: `附件体积超过上限（${MAX_ATTACHMENT_BYTES} 字节）` });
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
    } catch (err) {
      if (err instanceof Error && err.name === 'UploadSizeExceededError') {
        await reply.code(400).send({ code: 'UPLOAD_SIZE_EXCEEDED', message: err.message });
        return;
      }
      await reply.code(404).send({ code: 'UNKNOWN_UPLOAD', message: '上传会话不存在' });
    }
  });

  app.post('/v1/attachments/complete', async (request, reply) => {
    const body = (request.body ?? {}) as { uploadToken?: string };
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
      if (err instanceof Error && err.name === 'UnknownUploadTokenError') {
        await reply.code(404).send({ code: 'UNKNOWN_UPLOAD', message: '上传会话不存在' });
        return;
      }
      throw err;
    }
  });

  // 附件下载（SYNC-04 客户端拉取二进制文档用）
  app.get('/v1/attachments/:hash', async (request, reply) => {
    const { hash } = request.params as { hash: string };
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      await reply.code(400).send({ code: 'BAD_REQUEST', message: '附件哈希格式不正确' });
      return;
    }
    if (!store.hasAttachment(hash)) {
      await reply.code(404).send({ code: 'ATTACHMENT_NOT_FOUND', message: '附件不存在' });
      return;
    }
    const bytes = await store.readAttachment(hash);
    await reply.type('application/octet-stream').send(bytes);
  });

  // ---------- 管理端点（P3）：管理令牌鉴权，未配置 SYNC_ADMIN_TOKEN 时禁用 ----------

  app.post('/v1/admin/attachments/gc', async () => {
    const result = await store.gcAttachments();
    if (result.deleted.length > 0) await store.save();
    return result;
  });

  app.post('/v1/admin/log/compact', async (request) => {
    const body = (request.body ?? {}) as { keepEntries?: number };
    const keepEntries = typeof body.keepEntries === 'number' && body.keepEntries > 0 ? body.keepEntries : undefined;
    const result = store.server.compactLog(keepEntries ? { keepEntries } : undefined);
    if (result.trimmed > 0) await store.save();
    return { ...result, logLength: store.server.logLength() };
  });

  app.get('/v1/admin/stats', async () => {
    const snapshot = store.server.serialize();
    const activeDevices = store.devices.filter((d) => d.revokedAt === null).length;
    const attachmentBytes = [...store.attachments.values()].reduce((sum, a) => sum + a.size, 0);
    return {
      storage: backends.label,
      devices: { total: store.devices.length, active: activeDevices },
      documents: { live: snapshot.contents.length, tombstones: snapshot.tombstones.length },
      changeLog: { entries: snapshot.log.length },
      attachments: { count: store.attachments.size, bytes: attachmentBytes },
    };
  });

  return app;
}
