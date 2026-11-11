import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorView } from '@codemirror/view';
import { createLivePreview, renderedLinkUrlAt } from '../src/editor/live-preview.js';

function editor(text: string) {
  return EditorState.create({
    doc: `cursor\n\n${text}\n`,
    extensions: [markdown({ base: markdownLanguage }), createLivePreview({
      theme: 'light', resolveAsset: async () => null, renderFragment: async () => '',
    })],
  });
}

describe('live preview links', () => {
  it.each([
    ['<https://example.com/path>', 'https://example.com/path'],
    ['<reader@example.com>', 'mailto:reader@example.com'],
    ['https://example.com/path', 'https://example.com/path'],
    ['www.example.com/path', 'https://www.example.com/path'],
    ['www.example.com/reader@example.com', 'https://www.example.com/reader@example.com'],
    ['reader@example.com', 'mailto:reader@example.com'],
    ['[open document](next.md)', 'next.md'],
  ])('navigates %s without hiding the visible URL', (source, expected) => {
    const state = editor(source);
    const from = state.doc.toString().indexOf(source);
    expect(renderedLinkUrlAt(state, from + 4)).toBe(expected);
    const decorations = state.facet(EditorView.decorations);
    let linkMarked = false;
    let hidesVisibleText = false;
    for (const set of decorations) {
      if (typeof set === 'function') continue;
      set.between(from + 4, from + 5, (a, b, deco) => {
        if (deco.spec.class === 'cm-md-link-text') linkMarked = true;
        if (!deco.spec.class && a <= from + 4 && b > from + 4) hidesVisibleText = true;
      });
    }
    expect(linkMarked).toBe(true);
    expect(hidesVisibleText).toBe(false);
  });

  it('does not navigate image URLs, reference definitions, or the active source line', () => {
    const image = editor('![image](https://example.com/a.png)');
    expect(renderedLinkUrlAt(image, image.doc.toString().indexOf('example'))).toBeNull();
    const state = editor('<https://example.com>');
    const pos = state.doc.toString().indexOf('example');
    expect(renderedLinkUrlAt(state.update({ selection: { anchor: pos } }).state, pos)).toBeNull();
    const reference = editor('[target]: https://example.com');
    expect(renderedLinkUrlAt(reference, reference.doc.toString().indexOf('example'))).toBeNull();
  });

  it('preserves reference images until reference resolution is supported', () => {
    const state = editor('![caption][photo]\n\n[photo]: assets/p.png');
    const from = state.doc.toString().indexOf('![');
    for (const set of state.facet(EditorView.decorations)) {
      if (typeof set === 'function') continue;
      set.between(from, from + 17, (_a, _b, deco) => expect(deco.spec.widget).toBeUndefined());
    }
  });
});
