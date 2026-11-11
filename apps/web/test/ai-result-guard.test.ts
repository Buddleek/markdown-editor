import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorSession } from '@md/editor-core';
import { hashSelection } from '@md/ai-adapter';
import { validateRewriteTarget, type CapturedRequest, type RewriteTarget } from '../src/lib/ai-result-guard.js';

function fixture() {
  const text = 'same text; same text';
  const session = new EditorSession(text);
  const view = { state: EditorState.create({ doc: text, selection: { anchor: 0, head: 4 } }) };
  const current: RewriteTarget = { path: 'draft.md', session, view };
  const captured: CapturedRequest = {
    ...current,
    req: { kind: 'rewrite', instruction: '', selection: 'same', baseRevision: 0, selectionHash: hashSelection('same') },
    original: 'same', range: { from: 0, to: 4 },
  };
  return { current, captured, view, session };
}

describe('AI result target freshness', () => {
  it('accepts the original document, editor, session and unchanged range', () => {
    const { current, captured } = fixture();
    expect(validateRewriteTarget(captured, current)).toEqual({ ok: true });
  });

  it('rejects a replaced session with identical revision and selected text', () => {
    const { current, captured } = fixture();
    const replacement = new EditorSession(current.session.text);
    expect(replacement.version).toBe(current.session.version);
    expect(validateRewriteTarget(captured, { ...current, session: replacement })).toEqual({ ok: false, reason: 'target-changed' });
  });

  it('rejects another editor or document even with the same session', () => {
    const { current, captured } = fixture();
    expect(validateRewriteTarget(captured, { ...current, path: 'other.md' })).toEqual({ ok: false, reason: 'target-changed' });
    expect(validateRewriteTarget(captured, { ...current, view: { state: current.view.state } })).toEqual({ ok: false, reason: 'target-changed' });
    expect(validateRewriteTarget(captured, null)).toEqual({ ok: false, reason: 'target-changed' });
  });

  it('rejects moving the selection to identical text at another position', () => {
    const { current, captured, view } = fixture();
    view.state = view.state.update({ selection: { anchor: 11, head: 15 } }).state;
    expect(view.state.sliceDoc(11, 15)).toBe(captured.original);
    expect(validateRewriteTarget(captured, current)).toEqual({ ok: false, reason: 'selection-changed' });
  });

  it('rejects changed content at the captured range and later revisions', () => {
    const { current, captured, view, session } = fixture();
    view.state = view.state.update({ changes: { from: 0, to: 4, insert: 'edit' }, selection: { anchor: 0, head: 4 } }).state;
    expect(validateRewriteTarget(captured, current)).toEqual({ ok: false, reason: 'selection-changed' });
    view.state = view.state.update({ changes: { from: 0, to: 4, insert: 'same' }, selection: { anchor: 0, head: 4 } }).state;
    session.applyEdit(`${session.text}!`);
    expect(validateRewriteTarget(captured, current)).toEqual({ ok: false, reason: 'revision-moved' });
  });

  it('never dispatches an AI edit to a read-only state', () => {
    const { current, captured, view } = fixture();
    view.state = EditorState.create({ doc: current.session.text, selection: { anchor: 0, head: 4 }, extensions: EditorState.readOnly.of(true) });
    expect(validateRewriteTarget(captured, current)).toEqual({ ok: false, reason: 'read-only' });
  });
});
