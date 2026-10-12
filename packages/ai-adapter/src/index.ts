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
