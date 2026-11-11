import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { buildServer } from '../src/app.js';
import { SyncStore } from '../src/store.js';
import { SyncHttpClient, type SyncOperation } from '@md/sync-core';

let dirCounter = 0;
async function makeDataDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), `sync-server-${++dirCounter}-`));
}

let seq = 0;
function op(partial: Partial<SyncOperation> & { documentId: string }): SyncOperation {
  return {
    operationId: `op-${++seq}`,
    baseRevision: 0,
    type: 'upsert',
    payload: { content: '' },
    clientTime: Date.now(),
    ...partial,
  };
}

const FASTIFY_MISSING = (() => {
  try {
    require.resolve('fastify');
    return false;
  } catch {
    return true;
  }
})();

describe.skipIf(FASTIFY_MISSING)('sync-server 集成（inject 无网络）', () => {
  it('健康检查免鉴权；其余路由无令牌返回 401', async () => {
    const app = await buildServer({ dataDir: await makeDataDir() });
    expect((await app.inject({ method: 'GET', url: '/v1/health' })).statusCode).toBe(200);
    const unauth = await app.inject({ method: 'POST', url: '/v1/sync/operations', payload: {} });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().code).toBe('AUTH_REQUIRED');
    await app.close();
  });

  it('设备注册 → 操作/幂等/冲突/游标/墓碑（协议语义与参考实现一致）', async () => {
    const app = await buildServer({ dataDir: await makeDataDir() });
    const reg = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: { name: '测试机' } });
    expect(reg.statusCode).toBe(200);
    const { deviceId, token } = reg.json() as { deviceId: string; token: string };
    const auth = { authorization: `Bearer ${token}` };

    // applied
    const r1 = await app.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ operationId: 'op-a', documentId: 'd1', payload: { content: 'v1' } }),
    });
    expect(r1.json()).toMatchObject({ status: 'applied', revision: 1 });

    // 幂等：同 operationId 重试
    const r1b = await app.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ operationId: 'op-a', documentId: 'd1', payload: { content: 'v1' } }),
    });
    expect(r1b.json()).toMatchObject({ status: 'duplicate', revision: 1 });

    // 过期基线 → conflict
    const r2 = await app.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ operationId: 'op-b', documentId: 'd1', baseRevision: 0, payload: { content: '旧内容' } }),
    });
    expect(r2.json().status).toBe('conflict');

    // 墓碑
    const del = await app.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ operationId: 'op-c', documentId: 'd1', baseRevision: 1, type: 'delete', payload: {} }),
    });
    expect(del.json().status).toBe('applied');

    // 游标拉取：applied 的 upsert 与 delete 入日志；duplicate/conflict 不产生变更（协议正确）
    const changes = await app.inject({ method: 'GET', url: '/v1/sync/changes?cursor=0', headers: auth });
    const page = changes.json() as { cursor: string; changes: Array<{ type: string; deleted: boolean; deviceId?: string }> };
    expect(page.changes).toHaveLength(2);
    expect(page.changes[0].deviceId).toBe(deviceId);
    expect(page.changes[1].deleted).toBe(true);
    const empty = await app.inject({ method: 'GET', url: `/v1/sync/changes?cursor=${encodeURIComponent(page.cursor)}`, headers: auth });
    expect(empty.json().changes).toHaveLength(0);

    // 历史接口
    const history = await app.inject({ method: 'GET', url: '/v1/documents/d1/revisions', headers: auth });
    expect((history.json() as { revisions: unknown[] }).revisions).toHaveLength(2);
    await app.close();
  });

  it('附件三段式：init → 上传 → complete；哈希不符被拒（SYNC-04）', async () => {
    const app = await buildServer({ dataDir: await makeDataDir() });
    const reg = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: {} });
    const { token } = reg.json() as { token: string };
    const auth = { authorization: `Bearer ${token}` };

    const bytes = Buffer.from('附件字节内容');
    const hash = createHash('sha256').update(bytes).digest('hex');

    const init = await app.inject({ method: 'POST', url: '/v1/attachments/init', headers: auth, payload: { hash, size: bytes.length } });
    const { uploadToken } = init.json() as { uploadToken: string };

    await app.inject({ method: 'PUT', url: `/v1/attachments/${uploadToken}`, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: bytes });
    const done = await app.inject({ method: 'POST', url: '/v1/attachments/complete', headers: auth, payload: { uploadToken } });
    expect(done.json()).toMatchObject({ attachmentId: hash, size: bytes.length });

    // 哈希不符：声明正确的 size，上传同体积的不同内容 → complete 阶段校验拒绝
    const wrongHash = createHash('sha256').update('绝不匹配').digest('hex');
    const init2 = await app.inject({ method: 'POST', url: '/v1/attachments/init', headers: auth, payload: { hash: wrongHash, size: 3 } });
    const t2 = (init2.json() as { uploadToken: string }).uploadToken;
    await app.inject({ method: 'PUT', url: `/v1/attachments/${t2}`, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from('ABC') });
    const bad = await app.inject({ method: 'POST', url: '/v1/attachments/complete', headers: auth, payload: { uploadToken: t2 } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe('HASH_MISMATCH');

    // 超过声明体积：PUT 阶段即拒绝（防内存无界累积），会话作废
    const init3 = await app.inject({ method: 'POST', url: '/v1/attachments/init', headers: auth, payload: { hash: wrongHash, size: 2 } });
    const t3 = (init3.json() as { uploadToken: string }).uploadToken;
    const oversize = await app.inject({ method: 'PUT', url: `/v1/attachments/${t3}`, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from('ABC') });
    expect(oversize.statusCode).toBe(400);
    expect(oversize.json().code).toBe('UPLOAD_SIZE_EXCEEDED');
    const gone = await app.inject({ method: 'POST', url: '/v1/attachments/complete', headers: auth, payload: { uploadToken: t3 } });
    expect(gone.statusCode).toBe(404);

    // 声明超过上限的附件体积：init 阶段拒绝
    const huge = await app.inject({ method: 'POST', url: '/v1/attachments/init', headers: auth, payload: { hash: wrongHash, size: 1024 * 1024 * 1024 } });
    expect(huge.statusCode).toBe(400);
    expect(huge.json().code).toBe('ATTACHMENT_TOO_LARGE');
    await app.close();
  });

  it('设备撤销后令牌立即失效（SYNC-01）', async () => {
    const app = await buildServer({ dataDir: await makeDataDir() });
    const reg = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: { name: '将被撤销' } });
    const { deviceId, token } = reg.json() as { deviceId: string; token: string };
    const admin = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: { name: '管理机' } });
    const adminToken = (admin.json() as { token: string }).token;

    const revoke = await app.inject({
      method: 'POST', url: `/v1/devices/${deviceId}/revoke`,
      headers: { authorization: `Bearer ${adminToken}` }, payload: {},
    });
    expect(revoke.json()).toEqual({ ok: true });

    const after = await app.inject({
      method: 'POST', url: '/v1/sync/operations',
      headers: { authorization: `Bearer ${token}` },
      payload: op({ documentId: 'd1' }),
    });
    expect(after.statusCode).toBe(401);
    await app.close();
  });

  it('重启恢复：状态文件延续版本、幂等记忆与设备令牌', async () => {
    const dataDir = await makeDataDir();
    const app1 = await buildServer({ dataDir });
    const reg = await app1.inject({ method: 'POST', url: '/v1/devices/register', payload: { name: '重启前' } });
    const { token } = reg.json() as { token: string };
    const auth = { authorization: `Bearer ${token}` };
    await app1.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ operationId: 'op-persist', documentId: 'd1', payload: { content: '重启前内容' } }),
    });
    // 落盘文件存在
    const raw = await readFile(join(dataDir, 'sync-state.json'), 'utf8');
    expect(raw).toContain('op-persist');
    await app1.close();

    // 同数据目录重启
    const app2 = await buildServer({ dataDir });
    const replay = await app2.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ operationId: 'op-persist', documentId: 'd1', payload: { content: '重启前内容' } }),
    });
    expect(replay.json()).toMatchObject({ status: 'duplicate', revision: 1 }); // 幂等记忆跨重启
    const changes = await app2.inject({ method: 'GET', url: '/v1/sync/changes', headers: auth });
    expect(changes.json().changes[0].content).toBe('重启前内容');
    await app2.close();
    await rm(dataDir, { recursive: true, force: true });
  });
});

describe.skipIf(FASTIFY_MISSING)('SyncHttpClient 真实传输（listen + fetch）', () => {
  it('注册设备并完成推拉与附件上传', async () => {
    const dataDir = await makeDataDir();
    const app = await buildServer({ dataDir });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

    const client = new SyncHttpClient(baseUrl, null);
    await client.registerDevice('客户端A');

    const r1 = await client.applyOperation(op({ operationId: 'c-1', documentId: 'd1', payload: { content: '客户端写入' } }));
    expect(r1.status).toBe('applied');
    const page = await client.listChanges('0');
    expect(page.changes[0].content).toBe('客户端写入');

    // 超过 HTTP 单次 body 上限：客户端必须分片，完整字节仍通过 complete 哈希校验。
    const bytes = new Uint8Array(1024 * 1024 + 137).fill(0xa5);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const uploaded = await client.uploadAttachment(hash, bytes);
    expect(uploaded.attachmentId).toBe(hash);
    expect(await client.downloadAttachment(hash)).toEqual(bytes);

    // R11：同一附件重复上传——去重命中后直接返回，不再请求空上传会话
    const uploadedAgain = await client.uploadAttachment(hash, bytes);
    expect(uploadedAgain.attachmentId).toBe(hash);
    expect(uploadedAgain.size).toBe(bytes.length);

    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
});

describe('CR07 状态持久化的故障恢复', () => {
  it('首次落盘失败后，故障解除即可成功保存（队列不毒化）', async () => {
    const dataDir = await makeDataDir();
    const store = new SyncStore(dataDir);
    await store.load();
    // 故障注入：状态文件路径被目录占用 → 写入失败
    await mkdir(join(dataDir, 'sync-state.json'));
    store.registerDevice('device-a');
    await expect(store.save()).rejects.toThrow();
    // 故障解除：移除目录，下一次保存成功且内容完整
    await rm(join(dataDir, 'sync-state.json'), { recursive: true, force: true });
    await store.save();
    const raw = JSON.parse(await readFile(join(dataDir, 'sync-state.json'), 'utf8'));
    expect(raw.version).toBe(1);
    expect(raw.devices).toHaveLength(1);
    // 二次故障-恢复循环仍工作
    await mkdir(join(dataDir, 'sync-state.json'), { recursive: true }).catch(() => undefined);
    await rm(join(dataDir, 'sync-state.json'), { recursive: true, force: true });
    store.registerDevice('device-b');
    await store.save();
    const raw2 = JSON.parse(await readFile(join(dataDir, 'sync-state.json'), 'utf8'));
    expect(raw2.devices).toHaveLength(2);
    await rm(dataDir, { recursive: true, force: true });
  });

  it('写入走临时文件 + 原子替换：落盘内容是完整 JSON', async () => {
    const dataDir = await makeDataDir();
    const store = new SyncStore(dataDir);
    await store.load();
    store.registerDevice('device-x');
    await store.save();
    const raw = await readFile(join(dataDir, 'sync-state.json'), 'utf8');
    expect(() => JSON.parse(raw)).not.toThrow();
    await rm(dataDir, { recursive: true, force: true });
  });
});

describe('P3 附件 GC 与管理端点', () => {
  /** 注册设备并上传一个附件，返回 auth 头与哈希。 */
  async function uploadAttachment(app: Awaited<ReturnType<typeof buildServer>>, bytes: Buffer): Promise<{ auth: Record<string, string>; hash: string }> {
    const reg = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: { name: 'gc-dev' } });
    const { token } = reg.json() as { token: string };
    const auth = { authorization: `Bearer ${token}` };
    const hash = createHash('sha256').update(bytes).digest('hex');
    const init = await app.inject({ method: 'POST', url: '/v1/attachments/init', headers: auth, payload: { hash, size: bytes.length } });
    const { uploadToken } = init.json() as { uploadToken: string };
    await app.inject({ method: 'PUT', url: `/v1/attachments/${uploadToken}`, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: bytes });
    const done = await app.inject({ method: 'POST', url: '/v1/attachments/complete', headers: auth, payload: { uploadToken } });
    expect(done.json()).toMatchObject({ attachmentId: hash });
    return { auth, hash };
  }

  it('GC 保留可拉取历史的附件，日志压缩释放引用后才回收', async () => {
    const dataDir = await makeDataDir();
    const app = await buildServer({ dataDir });
    const store = (app as unknown as { store: SyncStore }).store;
    store.gcGraceMs = 0; // 测试：宽限期归零
    const { auth, hash } = await uploadAttachment(app, Buffer.from('将成孤儿的附件'));

    // 引用 → 下载可用
    await app.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ documentId: 'img.png', payload: { attachmentHash: hash } }),
    });
    expect(store.hasAttachment(hash)).toBe(true);

    // 删除文档后仍有历史 upsert 可被离线设备拉取，不能提前删字节。
    await app.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ documentId: 'img.png', baseRevision: 1, type: 'delete', payload: {} }),
    });
    expect(store.hasAttachment(hash)).toBe(true);
    expect(await readFile(join(dataDir, 'attachments', hash))).toEqual(Buffer.from('将成孤儿的附件'));
    store.server.compactLog({ keepEntries: 1 });
    await store.gcAttachments();
    await store.save();
    expect(store.hasAttachment(hash)).toBe(false);
    await expect(readFile(join(dataDir, 'attachments', hash))).rejects.toThrow();
    const raw = JSON.parse(await readFile(join(dataDir, 'sync-state.json'), 'utf8'));
    expect(Object.keys(raw.attachments)).not.toContain(hash);
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('GC 保留存活文档引用的附件；宽限期内的孤儿不清理', async () => {
    const adminToken = 'admin-secret-token';
    const app = await buildServer({ dataDir: await makeDataDir(), adminToken });
    const adminAuth = { authorization: `Bearer ${adminToken}` };
    const store = (app as unknown as { store: SyncStore }).store;
    store.gcGraceMs = 0;
    const live = await uploadAttachment(app, Buffer.from('存活附件'));
    const orphan = await uploadAttachment(app, Buffer.from('宽限期内的孤儿'));

    // live 被文档引用；orphan 上传后未引用（处于宽限窗口）
    await app.inject({
      method: 'POST', url: '/v1/sync/operations', headers: live.auth,
      payload: op({ documentId: 'keep.png', payload: { attachmentHash: live.hash } }),
    });

    // 恢复默认宽限期 → orphan（committedAt=现在）不清理，live 因被引用也保留
    store.gcGraceMs = 24 * 60 * 60 * 1000;
    const gc = await app.inject({ method: 'POST', url: '/v1/admin/attachments/gc', headers: adminAuth });
    expect(gc.statusCode).toBe(200);
    expect(gc.json()).toMatchObject({ scanned: 2, deleted: [], kept: 2 });
    expect(store.hasAttachment(live.hash)).toBe(true);
    expect(store.hasAttachment(orphan.hash)).toBe(true);

    // 宽限期归零再 GC：orphan 清理，live 因存活引用保留
    store.gcGraceMs = 0;
    const gc2 = await app.inject({ method: 'POST', url: '/v1/admin/attachments/gc', headers: adminAuth });
    expect(gc2.json()).toMatchObject({ scanned: 2, deleted: [orphan.hash], kept: 1 });
    expect(store.hasAttachment(live.hash)).toBe(true);
    expect(store.hasAttachment(orphan.hash)).toBe(false);
    await app.close();
  });

  it('注册邀请码：配置后缺失/错误 403，正确放行；未配置时无需邀请码', async () => {
    const invite = 'invite-secret';
    const app = await buildServer({ dataDir: await makeDataDir(), inviteCode: invite });

    const missing = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: { name: 'x' } });
    expect(missing.statusCode).toBe(403);
    expect(missing.json().code).toBe('INVITE_REQUIRED');

    const wrong = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: { name: 'x', inviteCode: '错误码' } });
    expect(wrong.statusCode).toBe(403);

    const ok = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: { name: 'x', inviteCode: invite } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toHaveProperty('token');
    await app.close();

    // 未配置邀请码：无需携带（既有开放注册行为不变）
    const open = await buildServer({ dataDir: await makeDataDir() });
    const free = await open.inject({ method: 'POST', url: '/v1/devices/register', payload: { name: 'y' } });
    expect(free.statusCode).toBe(200);
    await open.close();
  });

  it('管理端点：未配置管理令牌禁用；令牌不符 403；设备令牌不通用', async () => {
    const noAdmin = await buildServer({ dataDir: await makeDataDir() });
    const disabled = await noAdmin.inject({ method: 'GET', url: '/v1/admin/stats' });
    expect(disabled.statusCode).toBe(503);
    expect(disabled.json().code).toBe('ADMIN_DISABLED');
    await noAdmin.close();

    const adminToken = 'admin-secret-token';
    const app = await buildServer({ dataDir: await makeDataDir(), adminToken });
    const reg = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: {} });
    const deviceToken = (reg.json() as { token: string }).token;

    const wrong = await app.inject({ method: 'GET', url: '/v1/admin/stats', headers: { authorization: 'Bearer wrong' } });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json().code).toBe('ADMIN_REQUIRED');

    // 设备令牌不是管理令牌（互不通用）
    const asDevice = await app.inject({ method: 'GET', url: '/v1/admin/stats', headers: { authorization: `Bearer ${deviceToken}` } });
    expect(asDevice.statusCode).toBe(403);

    // 管理令牌访问设备端点同样不通（仍需设备令牌）
    const adminOnSync = await app.inject({ method: 'GET', url: '/v1/sync/changes', headers: { authorization: `Bearer ${adminToken}` } });
    expect(adminOnSync.statusCode).toBe(401);

    const ok = await app.inject({ method: 'GET', url: '/v1/admin/stats', headers: { authorization: `Bearer ${adminToken}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ devices: { total: 1, active: 1 }, documents: { live: 0, tombstones: 0 }, attachments: { count: 0 } });
    await app.close();
  });
});

describe('P3：日志压缩与存储抽象', () => {
  it('管理端点手动压缩：落后游标拿到合成快照并重建全部内容', async () => {
    const adminToken = 'admin-secret-token';
    const app = await buildServer({ dataDir: await makeDataDir(), adminToken });
    const adminAuth = { authorization: `Bearer ${adminToken}` };
    const reg = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: {} });
    const auth = { authorization: `Bearer ${(reg.json() as { token: string }).token}` };
    for (let i = 0; i < 5; i++) {
      await app.inject({ method: 'POST', url: '/v1/sync/operations', headers: auth,
        payload: op({ documentId: 'd' + i, payload: { content: '内容' + i } }) });
    }
    const compact = await app.inject({ method: 'POST', url: '/v1/admin/log/compact', headers: adminAuth, payload: { keepEntries: 1 } });
    expect(compact.json()).toMatchObject({ trimmed: 5 });
    const logLength = (compact.json() as { logLength: number }).logLength;
    expect(logLength).toBe(5); // 每个存活文档一份当前快照
    // 落后游标（0）夹取到窗口起点：分页拉完可重建全部存活文档
    const collected: Array<{ documentId: string; content?: string }> = [];
    let cursor = '0';
    for (;;) {
      const page = await app.inject({ method: 'GET', url: `/v1/sync/changes?cursor=${encodeURIComponent(cursor)}&limit=3`, headers: auth });
      const data = page.json() as { cursor: string; changes: Array<{ documentId: string; content?: string }>; hasMore: boolean };
      collected.push(...data.changes);
      cursor = data.cursor;
      if (!data.hasMore) break;
    }
    for (let i = 0; i < 5; i++) {
      expect(collected.some((c) => c.documentId === 'd' + i && c.content === '内容' + i)).toBe(true);
    }
    await app.close();
  });

  it('存储抽象：注入内存 backend 后行为等价（重启恢复语义由 backend 承担）', async () => {
    const { SyncStore } = await import('../src/store.js');
    const dataDir = await makeDataDir();
    let saved = 0;
    const memState = {
      data: null as null | { version: 1; devices: unknown[]; server: unknown; attachments: Record<string, unknown> },
      async load() { return this.data; },
      async save(state: NonNullable<typeof this.data>) { saved += 1; this.data = JSON.parse(JSON.stringify(state)); },
    };
    const blobs = new Map<string, Uint8Array>();
    const memBlobs = {
      async put(hash: string, bytes: Uint8Array) { blobs.set(hash, bytes); },
      async get(hash: string) { const b = blobs.get(hash); if (!b) throw new Error('missing'); return b; },
      async delete(hash: string) { blobs.delete(hash); },
    };
    const store = new SyncStore(dataDir, { state: memState, blobs: memBlobs });
    await store.load();
    const { deviceId, token } = store.registerDevice('mem-dev');
    await store.save();
    expect(saved).toBe(1);
    expect(store.authenticate(`Bearer ${token}`)?.deviceId).toBe(deviceId);
    // 重启（新实例同 backend）恢复设备与幂等记忆
    const store2 = new SyncStore(dataDir, { state: memState, blobs: memBlobs });
    await store2.load();
    expect(store2.authenticate(`Bearer ${token}`)?.deviceId).toBe(deviceId);
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });
});
describe('SYNC-04 附件通道（上传/去重/下载/协议引用）', () => {
  it('init → 上传 → complete → 引用 upsert → 下载 roundtrip', async () => {
    const app = await buildServer({ dataDir: await makeDataDir() });
    const reg = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: { name: 'dev' } });
    const { token } = reg.json() as { token: string };
    const auth = { authorization: `Bearer ${token}` };

    const bytes = new Uint8Array([0, 255, 1, 254, 42, 7, 7, 7]);
    const hash = createHash('sha256').update(bytes).digest('hex');

    // 三段式上传
    const init = await app.inject({ method: 'POST', url: '/v1/attachments/init', headers: auth, payload: { hash, size: bytes.length } });
    expect(init.json().deduplicated).toBeFalsy();
    const { uploadToken } = init.json() as { uploadToken: string };
    const put = await app.inject({
      method: 'PUT', url: `/v1/attachments/${uploadToken}`,
      headers: { ...auth, 'content-type': 'application/octet-stream' },
      payload: Buffer.from(bytes),
    });
    expect(put.statusCode).toBe(200);
    const complete = await app.inject({ method: 'POST', url: '/v1/attachments/complete', headers: auth, payload: { uploadToken } });
    expect(complete.json()).toMatchObject({ attachmentId: hash, size: bytes.length });

    // 附件引用 upsert（content 与 attachmentHash 二选一）
    const upsert = await app.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ operationId: 'att-1', documentId: 'img.png', payload: { attachmentHash: hash } }),
    });
    expect(upsert.json()).toMatchObject({ status: 'applied', revision: 1 });
    const both = await app.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ operationId: 'att-2', documentId: 'x.md', payload: { content: 'a', attachmentHash: hash } }),
    });
    expect(both.json().status).toBe('rejected');

    // 秒传去重：重复 init 同哈希直接返回已有附件（R11）
    const init2 = await app.inject({ method: 'POST', url: '/v1/attachments/init', headers: auth, payload: { hash, size: bytes.length } });
    expect(init2.json().deduplicated).toBe(true);

    // 下载走真实 HTTP（inject 按文本解码响应体，无法验证二进制）：
    // 同时覆盖 SyncHttpClient.downloadAttachment 的成功与错误路径
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const client = new SyncHttpClient(base, token);
    const downloaded = await client.downloadAttachment(hash);
    expect(Array.from(downloaded)).toEqual(Array.from(bytes));
    await expect(client.downloadAttachment('0'.repeat(64))).rejects.toMatchObject({ status: 404 });
    await expect(client.downloadAttachment('not-a-hash')).rejects.toMatchObject({ status: 400 });

    await app.close();
  });
});
