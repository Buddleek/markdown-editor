/**
 * 同步 HTTP 客户端传输（浏览器与 Node 18+ 通用，基于 fetch）。
 * 与 apps/sync-server 的接口一一对应；鉴权为设备令牌（SYNC-01 最小版）。
 * 限流退避、断网重试队列由上层（OperationQueue / M4 客户端引擎）负责，本层不重试。
 */

import type { ChangePage, OpResult, SyncOperation } from './index.js';

export interface RegisteredDevice {
  deviceId: string;
  token: string;
}

export class SyncHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SyncHttpError';
  }
}

export class SyncHttpClient {
  constructor(
    private readonly baseUrl: string,
    private token: string | null,
    // 浏览器的 fetch 对 this 敏感（经实例字段调用会抛 Illegal invocation），
    // 必须绑定到全局对象；Node/undici 的 fetch 则不敏感
    private readonly fetchImpl: typeof fetch = fetch.bind(globalThis),
  ) {}

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
    opts: { auth?: boolean; raw?: Uint8Array } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (opts.auth !== false && this.token) headers.Authorization = `Bearer ${this.token}`;
    let payload: BodyInit | undefined;
    if (opts.raw) {
      headers['Content-Type'] = 'application/octet-stream';
      // 复制出精确的 ArrayBuffer（TS 5.9 严格 BodySource 类型兼容）
      const raw = opts.raw;
      payload = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: payload,
    });
    if (!res.ok) {
      let code = 'HTTP_ERROR';
      let message = `${res.status} ${res.statusText}`;
      try {
        const parsed = (await res.json()) as { code?: string; message?: string };
        code = parsed.code ?? code;
        message = parsed.message ?? message;
      } catch {
        // 非 JSON 错误体
      }
      throw new SyncHttpError(res.status, code, message);
    }
    return (await res.json()) as T;
  }

  /** 注册设备（免鉴权；服务器开启邀请码时必须传入），返回设备 ID 与令牌。 */
  async registerDevice(name: string, inviteCode?: string): Promise<RegisteredDevice> {
    const body = inviteCode ? { name, inviteCode } : { name };
    const result = await this.request<RegisteredDevice>('POST', '/v1/devices/register', body, { auth: false });
    this.token = result.token;
    return result;
  }

  setToken(token: string): void {
    this.token = token;
  }

  async applyOperation(op: SyncOperation, meta?: { deviceId?: string }): Promise<OpResult> {
    return this.request<OpResult>('POST', '/v1/sync/operations', { ...op, deviceId: meta?.deviceId });
  }

  async listChanges(cursor = '0', limit = 100): Promise<ChangePage> {
    return this.request<ChangePage>('GET', `/v1/sync/changes?cursor=${encodeURIComponent(cursor)}&limit=${limit}`);
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.request('POST', `/v1/devices/${encodeURIComponent(deviceId)}/revoke`, {});
  }

  /** 附件三段式：init → 上传字节 → complete（服务器校验哈希后提交，SYNC-04）。
   *  服务器命中同哈希秒传去重时直接返回已有附件，不再发起无效上传（R11）。 */
  async uploadAttachment(hash: string, bytes: Uint8Array): Promise<{ attachmentId: string; size: number }> {
    const init = await this.request<{
      uploadToken: string;
      deduplicated?: boolean;
      attachmentId?: string;
    }>('POST', '/v1/attachments/init', { hash, size: bytes.byteLength });
    if (init.deduplicated && init.attachmentId) {
      return { attachmentId: init.attachmentId, size: bytes.byteLength };
    }
    // 服务端每次 HTTP 请求默认最多接收 1 MiB；大附件按顺序追加，complete 时统一校验。
    const chunkSize = 1024 * 1024;
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
      await this.request('PUT', `/v1/attachments/${encodeURIComponent(init.uploadToken)}`, undefined, {
        raw: bytes.subarray(offset, offset + chunkSize),
      });
    }
    return this.request<{ attachmentId: string; size: number }>('POST', '/v1/attachments/complete', {
      uploadToken: init.uploadToken,
    });
  }

  /** 按哈希下载附件字节（SYNC-04）。 */
  async downloadAttachment(hash: string): Promise<Uint8Array> {
    return this.requestBytes(`/v1/attachments/${encodeURIComponent(hash)}`);
  }

  private async requestBytes(path: string): Promise<Uint8Array> {
    const headers: Record<string, string> = {};
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, { headers });
    if (!res.ok) {
      let code = 'HTTP_ERROR';
      let message = `${res.status} ${res.statusText}`;
      try {
        const parsed = (await res.json()) as { code?: string; message?: string };
        code = parsed.code ?? code;
        message = parsed.message ?? message;
      } catch {
        // 非 JSON 错误体
      }
      throw new SyncHttpError(res.status, code, message);
    }
    return new Uint8Array(await res.arrayBuffer());
  }
}
