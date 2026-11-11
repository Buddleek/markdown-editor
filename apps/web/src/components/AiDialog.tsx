import { useEffect, useRef, useState } from 'react';
import { Button, Modal, useToast } from '@md/ui';
import { HttpAIProvider, hashSelection, type AITaskKind, type AIRewriteRequest, type AIRewriteResult } from '@md/ai-adapter';
import { diffLines } from '../lib/diff.js';
import { getAiApiKey, loadAiSettings } from '../lib/settings.js';
import { useWorkspace } from '../state/workspace.js';
import { validateRewriteTarget, type CapturedRequest } from '../lib/ai-result-guard.js';

/**
 * AI 改写对话框（v1.x，计划书第 7 章安全边界的应用侧落地）：
 * - 最小上下文：只发送选区 + 指令 +（用户显式勾选的）段落级前后文；
 * - 显式授权：发送范围与目标服务在发送前明示，点击「发送给 AI」即授权
 *   （AIConsentGate 的 UI 实现）；AI 默认关闭，未配置时入口直接提示；
 * - freshness：发起时记录 baseRevision + selectionHash，接受前重新校验，
 *   过期结果不得直接写入，只能复制后手动合并（建议式合并路径）；
 * - diff 接受：结果以行级差异呈现，接受时作为单个事务提交（一次撤销）。
 * 模型失败不阻塞保存路径：本对话框与保存链路完全独立。
 */

const KIND_OPTIONS: Array<{ id: AITaskKind; label: string }> = [
  { id: 'rewrite', label: '改写' },
  { id: 'summarize', label: '摘要' },
  { id: 'translate', label: '翻译' },
  { id: 'structure-suggest', label: '结构建议' },
];

/** 选区前后各取一段（至最近空行，封顶 400 字）作为可选上下文。 */
function paragraphAround(docText: string, from: number, to: number, side: 'before' | 'after'): string {
  if (side === 'before') {
    const before = docText.slice(0, from).replace(/\s+$/, '');
    const start = before.lastIndexOf('\n\n');
    const para = start === -1 ? before : before.slice(start + 2);
    return para.length > 400 ? para.slice(-400) : para;
  }
  const after = docText.slice(to).replace(/^\s+/, '');
  const end = after.indexOf('\n\n');
  const para = end === -1 ? after : after.slice(0, end);
  return para.length > 400 ? para.slice(0, 400) : para;
}

export function AiDialog({ onClose }: { onClose: () => void }) {
  const w = useWorkspace();
  const toast = useToast();
  const view = w.editorViewRef.current;
  const [phase, setPhase] = useState<'form' | 'running' | 'result'>('form');
  const [kind, setKind] = useState<AITaskKind>('rewrite');
  const [instruction, setInstruction] = useState('');
  const [withContext, setWithContext] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AIRewriteResult | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const capturedRef = useRef<CapturedRequest | null>(null);
  const settings = loadAiSettings();

  useEffect(() => () => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  // 打开前置检查：只读文档不支持改写（dispatch 会绕过只读拦截，必须在入口挡住）
  useEffect(() => {
    if (w.activeDoc && !w.activeDoc.encodingOk) {
      toast.show('非 UTF-8 只读文档不支持 AI 改写', { kind: 'error' });
      onClose();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!view || !w.activeDoc || !w.activePath) return null;
  const activeDoc = w.activeDoc; // 闭包内使用（TS 对属性收窄不跨函数边界）
  const path = w.activePath;
  const doc = view.state.doc;
  const selection = view.state.selection.main;
  const original = doc.sliceString(selection.from, selection.to);

  const scopeText = `发送范围：选区 ${original.length} 字 + 任务指令${withContext ? ' + 前后各一段参考上下文' : ''}（绝不发送整篇文档）\n目标服务：${settings.endpoint.trim()}\n模型：${settings.model.trim()}`;

  const send = async () => {
    if (abortRef.current) return;
    if (w.editorViewRef.current !== view || !w.isSessionOpen(path, activeDoc.session) || view.state.readOnly) {
      setError('当前文档已变化，请关闭后重新选择文本。');
      return;
    }
    const contextBefore = withContext && selection.from > 0 ? paragraphAround(doc.toString(), selection.from, selection.to, 'before') : undefined;
    const contextAfter = withContext && selection.to < doc.length ? paragraphAround(doc.toString(), selection.from, selection.to, 'after') : undefined;
    const req: AIRewriteRequest = {
      kind,
      instruction,
      selection: original,
      contextBefore: contextBefore || undefined,
      contextAfter: contextAfter || undefined,
      baseRevision: activeDoc.session.version,
      selectionHash: hashSelection(original),
    };
    capturedRef.current = { req, range: { from: selection.from, to: selection.to }, original, path, session: activeDoc.session, view };
    setError(null);
    setResult(null);
    setPhase('running');
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const provider = new HttpAIProvider({
        endpoint: settings.endpoint.trim(),
        apiKey: getAiApiKey() || undefined,
        model: settings.model.trim(),
      });
      const res = await provider.rewrite(req, controller.signal);
      if (abortRef.current !== controller) return;
      if (controller.signal.aborted) {
        setPhase('form');
        return;
      }
      setResult(res);
      setPhase('result');
    } catch (err) {
      if (abortRef.current !== controller) return;
      if (controller.signal.aborted) {
        setPhase('form');
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
      setPhase('form');
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const accept = () => {
    const captured = capturedRef.current;
    if (!captured || !result) return;
    const currentView = w.editorViewRef.current;
    const currentSession = w.getSession(path);
    const freshness = validateRewriteTarget(captured, currentView && currentSession ? { path, session: currentSession, view: currentView } : null);
    if (!freshness.ok) {
      setError(
        freshness.reason === 'target-changed' || freshness.reason === 'read-only'
          ? '文档会话已变化，结果已过期：请复制结果手动合并，或关闭后重试。'
          : freshness.reason === 'revision-moved'
          ? '文档在 AI 运行期间发生了编辑，结果已过期：请复制结果手动合并，或关闭后重试。'
          : '选区内容已变化，结果已过期：请复制结果手动合并，或重新选择文本后重试。',
      );
      return;
    }
    // 单事务提交：一次 dispatch = 一步撤销；编辑经 updateListener 驱动保存链路
    currentView!.dispatch({
      changes: { from: captured.range.from, to: captured.range.to, insert: result.replacement },
      selection: { anchor: captured.range.from + result.replacement.length },
    });
    currentView!.focus();
    onClose();
  };

  const copyResult = async () => {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.replacement);
      toast.show('已复制 AI 结果');
    } catch {
      toast.show('复制失败：请手动选择结果文本复制', { kind: 'error' });
    }
  };

  const diffRows = result ? diffLines(capturedRef.current!.original, result.replacement) : [];

  // 运行中经 Esc/遮罩关闭：先中止在途请求，避免悬挂的 AbortController
  const handleClose = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    onClose();
  };

  return (
    <Modal title="AI 助手" onClose={handleClose} width={560}>
      {phase !== 'result' && (
        <>
          <div className="form-row">
            <label htmlFor="ai-kind">任务</label>
            <div role="radiogroup" aria-label="AI 任务类型" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {KIND_OPTIONS.map((k) => (
                <button
                  key={k.id}
                  type="button"
                  role="radio"
                  aria-checked={kind === k.id}
                  className="tool-btn"
                  style={kind === k.id ? { background: 'var(--accent-soft)', color: 'var(--accent)', fontWeight: 600 } : undefined}
                  disabled={phase === 'running'}
                  onClick={() => setKind(k.id)}
                >
                  {k.label}
                </button>
              ))}
            </div>
          </div>
          <div className="form-row">
            <label htmlFor="ai-instruction">指令（可选，如目标语言、风格要求）</label>
            <input
              id="ai-instruction"
              type="text"
              value={instruction}
              disabled={phase === 'running'}
              onChange={(e) => setInstruction(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && phase === 'form' && void send()}
              placeholder="例：更口语化 / 翻译为英文"
            />
          </div>
          <div className="form-row">
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 400 }}>
              <input
                type="checkbox"
                checked={withContext}
                disabled={phase === 'running'}
                onChange={(e) => setWithContext(e.target.checked)}
              />
              附带前后各一段作为参考上下文（默认不发送）
            </label>
          </div>
          <pre className="form-hint" style={{ whiteSpace: 'pre-wrap', margin: '8px 0' }}>
            {scopeText}
          </pre>
          {error && (
            <p style={{ color: 'var(--danger)', fontSize: 12.5, margin: '8px 0' }} role="alert">
              {error}
            </p>
          )}
          <div className="modal-actions">
            <Button onClick={onClose} disabled={phase === 'running'}>
              取消
            </Button>
            {phase === 'running' ? (
              <Button onClick={() => abortRef.current?.abort()}>取消请求</Button>
            ) : (
              <Button variant="primary" onClick={() => void send()}>
                发送给 AI
              </Button>
            )}
          </div>
        </>
      )}
      {phase === 'result' && result && (
        <>
          <p className="form-hint" style={{ margin: '0 0 8px' }}>
            模型 {result.model} · 请确认下方差异后接受；接受前会重新校验文档与选区是否已变化。
          </p>
          <div className="diff-view" aria-label="AI 改写差异">
            {diffRows.map((row, i) => (
              <div key={i} className={`diff-row ${row.type === 'add' ? 'diff-add' : row.type === 'del' ? 'diff-del' : ''}`}>
                <span className="diff-sign">{row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' '}</span>
                <span className="diff-text">{row.text}</span>
              </div>
            ))}
          </div>
          {error && (
            <p style={{ color: 'var(--warn)', fontSize: 12.5, margin: '8px 0' }} role="alert">
              {error}
            </p>
          )}
          <div className="modal-actions">
            <Button onClick={copyResult}>复制结果</Button>
            <Button onClick={onClose}>放弃</Button>
            <Button variant="primary" onClick={accept}>
              接受改写
            </Button>
          </div>
        </>
      )}
    </Modal>
  );
}
