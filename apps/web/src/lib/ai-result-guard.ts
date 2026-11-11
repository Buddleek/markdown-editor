import type { EditorState } from '@codemirror/state';
import type { EditorSession } from '@md/editor-core';
import { DefaultFreshnessChecker, hashSelection, type AIRewriteRequest, type Freshness } from '@md/ai-adapter';

export interface RewriteTarget {
  path: string;
  session: EditorSession;
  view: { readonly state: EditorState };
}

export interface CapturedRequest extends RewriteTarget {
  req: AIRewriteRequest;
  range: { from: number; to: number };
  original: string;
}

/** 版本号只在一次会话内唯一；还需绑定原编辑器、文档和选区位置。 */
export function validateRewriteTarget(
  captured: CapturedRequest,
  current: RewriteTarget | null,
): Freshness | { ok: false; reason: 'target-changed' | 'read-only' } {
  if (!current || captured.path !== current.path || captured.session !== current.session || captured.view !== current.view) {
    return { ok: false, reason: 'target-changed' };
  }
  const { state } = current.view;
  if (state.readOnly) return { ok: false, reason: 'read-only' };
  const { from, to } = captured.range;
  const selected = state.selection.main;
  if (selected.from !== from || selected.to !== to || to > state.doc.length || state.doc.sliceString(from, to) !== captured.original) {
    return { ok: false, reason: 'selection-changed' };
  }
  return new DefaultFreshnessChecker().validate(captured.req, current.session.version, hashSelection(state.doc.sliceString(from, to)));
}
