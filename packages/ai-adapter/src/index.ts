/**
 * AI 适配器契约（v1.x，计划书第 7 章）。当前包只定义接口，不含任何实现。
 *
 * 安全边界（不可妥协）：
 * - AI 默认关闭；每次调用前必须向用户展示发送范围与目标服务并获明确同意；
 * - 最小上下文：只发送选区与必要背景，绝不默认发送整篇文档；
 * - 生成时记录 documentId、baseRevision 与选区哈希；返回结果必须经
 *   validateFreshness 校验，过期结果只能作为建议进入合并流程；
 * - 输出一律先以 diff 呈现，用户接受后作为一个可撤销事务提交；
 * - 模型失败不得阻塞保存路径。
 */

export type AITaskKind = 'rewrite' | 'summarize' | 'translate' | 'structure-suggest';

export interface AIRewriteRequest {
  kind: AITaskKind;
  /** 用户选中的原文（最小上下文） */
  selection: string;
  /** 用户指令，如翻译目标语言、改写风格 */
  instruction: string;
  /** 可选的少量前后文（段落级），默认不发送 */
  contextBefore?: string;
  contextAfter?: string;
  /** 发起时的文档基线版本 */
  baseRevision: number;
  /** 选区哈希：用于过期校验 */
  selectionHash: string;
}

export interface AIRewriteResult {
  /** 模型给出的替换文本（尚未写入文档） */
  replacement: string;
  model: string;
  /** 供审计的请求标识 */
  requestId: string;
}

/** 过期校验：编辑发生后（版本或选区哈希变化）旧结果不得直接写入。 */
export type Freshness =
  | { ok: true }
  | { ok: false; reason: 'revision-moved' | 'selection-changed' };

export interface AIFreshnessChecker {
  validate(req: AIRewriteRequest, currentRevision: number, currentSelectionHash: string): Freshness;
}

/** 能力提供方。实现必须支持取消（AbortSignal）与超时。 */
export interface AIProvider {
  readonly id: string;
  readonly label: string;
  rewrite(req: AIRewriteRequest, signal?: AbortSignal): Promise<AIRewriteResult>;
}

/** 授权门：拒绝未授权请求；展示发送范围摘要。 */
export interface AIConsentGate {
  describeScope(req: AIRewriteRequest): string;
  /** 返回 false 时不得发起网络请求 */
  requestConsent(req: AIRewriteRequest): Promise<boolean>;
}

// ================= 实现（v1：OpenAI 兼容 HTTP 提供方） =================

/**
 * 选区哈希（freshness 校验用）：FNV-1a 32 位双种子，非加密哈希——
 * 只用于「内容是否变化」的比较，不承担防篡改职责。
 */
export function hashSelection(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = (h1 ^ c) >>> 0;
    h1 = (h1 * 0x01000193) >>> 0;
    h2 = (h2 ^ ((c << 1) | (i & 1))) >>> 0;
    h2 = (h2 * 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/** 默认过期校验：版本变化优先于选区变化（内容都变了，选区结论无意义）。 */
export class DefaultFreshnessChecker implements AIFreshnessChecker {
  validate(req: AIRewriteRequest, currentRevision: number, currentSelectionHash: string): Freshness {
    if (currentRevision !== req.baseRevision) return { ok: false, reason: 'revision-moved' };
    if (currentSelectionHash !== req.selectionHash) return { ok: false, reason: 'selection-changed' };
    return { ok: true };
  }
}

/** 测试/默认关闭场景用：固定放行或拒绝。 */
export class StaticConsentGate implements AIConsentGate {
  constructor(private readonly allow: boolean) {}
  describeScope(req: AIRewriteRequest): string {
    return `选区 ${req.selection.length} 字 + 指令`;
  }
  async requestConsent(): Promise<boolean> {
    return this.allow;
  }
}

export interface HttpAIProviderConfig {
  /**
   * OpenAI 兼容服务地址：填根地址（如 https://api.openai.com 或本地推理服务
   * http://127.0.0.1:11434）、以 /v1 结尾的地址或完整的 chat/completions 地址均可。
   */
  endpoint: string;
  /** API 密钥；本地免鉴权服务可留空 */
  apiKey?: string;
  model: string;
  /** 请求超时（默认 120s；模型生成可能较慢） */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const TASK_PROMPTS: Record<AITaskKind, (instruction: string) => string> = {
  rewrite: (i) => `改写下面的文本。要求：${i || '保持原意，表达更清晰流畅'}`,
  summarize: (i) => `总结提炼下面的文本。要求：${i || '提炼要点，保留关键信息与原意'}`,
  translate: (i) => `翻译下面的文本。要求：${i || '译为中文；若原文已是中文则译为英文'}`,
  'structure-suggest': (i) => `在不丢失信息的前提下重组下面文本的结构（层级、段落、列表）。要求：${i || '使结构更清晰'}`,
};

const SYSTEM_PROMPT =
  '你是专业的写作助手。只输出处理结果文本本身：不要解释、不要前后缀、' +
  '不要把结果包进 Markdown 代码围栏（除非结果本身是代码）。保持正文的 Markdown 语法。';

/** OpenAI 兼容 chat/completions 提供方：最小上下文（只发送选区+指令+可选段落上下文）。 */
export class HttpAIProvider implements AIProvider {
  readonly id = 'http-openai-compatible';
  readonly label: string;
  private readonly completionsUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly config: HttpAIProviderConfig) {
    if (!config.endpoint.trim()) throw new Error('AI 服务地址不能为空');
    if (!config.model.trim()) throw new Error('AI 模型不能为空');
    const url = new URL(config.endpoint.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('AI 服务地址必须使用 HTTP 或 HTTPS');
    const base = url.pathname.replace(/\/+$/, '');
    url.pathname = base.endsWith('/chat/completions') ? base : base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
    this.completionsUrl = url.href;
    this.label = config.model;
    this.fetchImpl = config.fetchImpl ?? fetch.bind(globalThis);
    this.timeoutMs = config.timeoutMs ?? 120_000;
  }

  async rewrite(req: AIRewriteRequest, signal?: AbortSignal): Promise<AIRewriteResult> {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error(`AI 请求超时（${this.timeoutMs}ms）`)), this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.completionsUrl, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: this.config.model,
          messages: this.buildMessages(req),
        }),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`AI 服务返回 ${res.status}：${detail.slice(0, 200) || res.statusText}`);
      }
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
      controller.signal.throwIfAborted();
      const raw = data.choices?.[0]?.message?.content;
      const replacement = (typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.map((p: unknown) => {
        if (typeof p === 'string') return p;
        return p && typeof p === 'object' && 'text' in p && typeof p.text === 'string' ? p.text : '';
      }).join('') : '')
        .replace(/^```[a-z]*\r?\n([\s\S]*?)\r?\n```$/i, '$1') // 模型偶尔违反指令包围栏：剥一层
        .replace(/^\n+|\n+$/g, '');
      if (!replacement) throw new Error('AI 服务返回了空结果');
      return { replacement, model: this.config.model, requestId: randomRequestId() };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** 最小上下文组装：只含任务指令 + 选区 +（可选）段落级前后文，绝无整篇文档。 */
  private buildMessages(req: AIRewriteRequest): Array<{ role: 'system' | 'user'; content: string }> {
    const parts: string[] = [TASK_PROMPTS[req.kind](req.instruction.trim())];
    if (req.contextBefore) parts.push(`【上文，仅供参考，不要输出】\n${req.contextBefore}`);
    if (req.contextAfter) parts.push(`【下文，仅供参考，不要输出】\n${req.contextAfter}`);
    parts.push(`【正文】\n${req.selection}`);
    return [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: parts.join('\n\n') },
    ];
  }
}

function randomRequestId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
