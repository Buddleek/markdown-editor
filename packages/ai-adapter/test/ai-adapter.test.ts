import { describe, expect, it, vi } from 'vitest';
import {
  DefaultFreshnessChecker,
  HttpAIProvider,
  StaticConsentGate,
  hashSelection,
  type AIRewriteRequest,
} from '../src/index.js';

function makeRequest(partial: Partial<AIRewriteRequest> = {}): AIRewriteRequest {
  return {
    kind: 'rewrite',
    selection: '要改写的句子。',
    instruction: '更简洁',
    baseRevision: 7,
    selectionHash: hashSelection('要改写的句子。'),
    ...partial,
  };
}

describe('hashSelection', () => {
  it('同文本哈希稳定，不同文本哈希不同（含 CJK）', () => {
    expect(hashSelection('中文选区')).toBe(hashSelection('中文选区'));
    expect(hashSelection('中文选区')).not.toBe(hashSelection('中文选去'));
    expect(hashSelection('')).not.toBe(hashSelection(' '));
    expect(hashSelection('中文选区')).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('DefaultFreshnessChecker', () => {
  const checker = new DefaultFreshnessChecker();
  const req = makeRequest();

  it('版本与选区哈希都未变化 → ok', () => {
    expect(checker.validate(req, 7, req.selectionHash)).toEqual({ ok: true });
  });

  it('版本变化 → revision-moved（优先于选区结论）', () => {
    expect(checker.validate(req, 8, req.selectionHash)).toEqual({ ok: false, reason: 'revision-moved' });
  });

  it('版本相同选区变化 → selection-changed', () => {
    expect(checker.validate(req, 7, hashSelection('别的文本'))).toEqual({ ok: false, reason: 'selection-changed' });
  });
});

describe('StaticConsentGate', () => {
  it('拒绝时不放行；describeScope 摘要包含选区规模', async () => {
    const deny = new StaticConsentGate(false);
    const req = makeRequest();
    expect(deny.describeScope(req)).toContain('选区 7 字');
    expect(await deny.requestConsent(req)).toBe(false);
    expect(await new StaticConsentGate(true).requestConsent(req)).toBe(true);
  });
});

describe('HttpAIProvider', () => {
  it.each([
    ['https://ai.example', 'https://ai.example/v1/chat/completions'],
    ['https://ai.example/v1/', 'https://ai.example/v1/chat/completions'],
    ['https://ai.example/proxy/v1', 'https://ai.example/proxy/v1/chat/completions'],
    ['https://ai.example/v1/chat/completions/', 'https://ai.example/v1/chat/completions'],
    ['https://ai.example/v1/?tenant=test', 'https://ai.example/v1/chat/completions?tenant=test'],
  ])('正常拼接地址 %s', async (endpoint, expected) => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })));
    await new HttpAIProvider({ endpoint, model: 'm', fetchImpl }).rewrite(makeRequest());
    expect(fetchImpl).toHaveBeenCalledWith(expected, expect.anything());
  });

  it('已取消的 signal 不再发出网络请求', async () => {
    const fetchImpl = vi.fn();
    const controller = new AbortController();
    const reason = new Error('cancelled before sending');
    controller.abort(reason);
    const provider = new HttpAIProvider({ endpoint: 'https://ai.example/v1', model: 'm', fetchImpl });
    await expect(provider.rewrite(makeRequest(), controller.signal)).rejects.toBe(reason);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('响应解析期间取消后不得返回可接受的结果', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled while reading');
    const fetchImpl = vi.fn(async () => {
      controller.abort(reason);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'too late' } }] }));
    });
    const provider = new HttpAIProvider({ endpoint: 'https://ai.example', model: 'm', fetchImpl });
    await expect(provider.rewrite(makeRequest(), controller.signal)).rejects.toBe(reason);
  });

  it('正确读取分段文本结果，不把对象变为正文', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: [
      { type: 'text', text: 'first ' }, { type: 'text', text: 'second' }, { type: 'image', url: 'ignored' },
    ] } }] })));
    const result = await new HttpAIProvider({ endpoint: 'https://ai.example', model: 'm', fetchImpl }).rewrite(makeRequest());
    expect(result.replacement).toBe('first second');
  });

  it('发送最小上下文（选区+指令+可选前后文，无整篇文档），带鉴权头与模型', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '改写结果' } }] }), { status: 200 }),
    );
    const provider = new HttpAIProvider({
      endpoint: 'https://ai.example',
      apiKey: 'sk-test',
      model: 'test-model',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = await provider.rewrite(
      makeRequest({ contextBefore: '上文段落。', contextAfter: '下文段落。' }),
    );
    expect(result).toMatchObject({ replacement: '改写结果', model: 'test-model' });
    expect(result.requestId).toBeTruthy();

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://ai.example/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
    const body = JSON.parse(init.body as string) as { model: string; messages: Array<{ role: string; content: string }> };
    expect(body.model).toBe('test-model');
    const user = body.messages.find((m) => m.role === 'user')!.content;
    expect(user).toContain('【正文】');
    expect(user).toContain('要改写的句子');
    expect(user).toContain('【上文，仅供参考，不要输出】');
    expect(user).toContain('上文段落。');
    // 最小上下文：只出现在显式传入的片段中，系统消息不含文档
    const system = body.messages.find((m) => m.role === 'system')!.content;
    expect(system).not.toContain('上文段落');
  });

  it('HTTP 错误抛出带状态码的信息；空结果拒绝', async () => {
    const provider = new HttpAIProvider({
      endpoint: 'http://127.0.0.1:9/v1/chat/completions',
      model: 'm',
      fetchImpl: (async () => new Response('{"error":"boom"}', { status: 500 })) as unknown as typeof fetch,
    });
    await expect(provider.rewrite(makeRequest())).rejects.toThrow(/AI 服务返回 500/);

    const empty = new HttpAIProvider({
      endpoint: 'http://x',
      model: 'm',
      fetchImpl: (async () => new Response(JSON.stringify({ choices: [{ message: { content: '' } }] }), { status: 200 })) as unknown as typeof fetch,
    });
    await expect(empty.rewrite(makeRequest())).rejects.toThrow(/空结果/);
  });

  it('剥掉模型输出的整体代码围栏；外部 signal 取消传播到 fetch', async () => {
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }) as unknown as typeof fetch;
    const provider = new HttpAIProvider({ endpoint: 'http://x', model: 'm', fetchImpl });
    const controller = new AbortController();
    const pending = provider.rewrite(makeRequest(), controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow();

    const fenced = new HttpAIProvider({
      endpoint: 'http://x',
      model: 'm',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: '```markdown\n**结果**\n```' } }] }), { status: 200 })) as unknown as typeof fetch,
    });
    expect((await fenced.rewrite(makeRequest())).replacement).toBe('**结果**');
  });
});
