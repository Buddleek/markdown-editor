import type { Command, EditorView } from '@codemirror/view';

type Cmd = Command;

/** 只读文档（非 UTF-8）拒绝程序化修改：readOnly 只拦截用户键入，
 *  不拦截 dispatch——工具栏命令、快捷键都会绕过，必须显式防护。 */
function readOnly(view: EditorView): boolean {
  return view.state.readOnly;
}

/** 行前缀切换：全部已带前缀则去除，否则添加。 */
function toggleLinePrefix(prefix: string, stripPattern: RegExp): Cmd {
  return (view: EditorView) => {
    if (readOnly(view)) return false;
    const { state } = view;
    const range = state.selection.main;
    const first = state.doc.lineAt(range.from).number;
    const last = state.doc.lineAt(range.to).number;
    const lines = [];
    for (let n = first; n <= last; n++) lines.push(state.doc.line(n));
    const allHave = lines.every((l) => stripPattern.test(l.text));
    const changes: Array<{ from: number; to?: number; insert: string }> = [];
    let deltaBefore = 0;
    for (const line of lines) {
      if (allHave) {
        const m = stripPattern.exec(line.text);
        const len = m ? m[0].length : 0;
        if (len > 0) changes.push({ from: line.from, to: line.from + len, insert: '' });
        if (line.number === first) deltaBefore -= len;
      } else {
        changes.push({ from: line.from, insert: prefix });
        if (line.number === first) deltaBefore += prefix.length;
      }
    }
    if (changes.length === 0) return false;
    const anchor = Math.max(0, Math.min(state.doc.length + deltaBefore, range.anchor + deltaBefore));
    view.dispatch({ changes, selection: { anchor } });
    view.focus();
    return true;
  };
}

/** 标题：将所选行设为指定级别；已是该级别则取消。 */
function setHeading(level: number): Cmd {
  return (view: EditorView) => {
    if (readOnly(view)) return false;
    const { state } = view;
    const range = state.selection.main;
    const first = state.doc.lineAt(range.from).number;
    const last = state.doc.lineAt(range.to).number;
    const changes: Array<{ from: number; to?: number; insert: string }> = [];
    let deltaBefore = 0;
    for (let n = first; n <= last; n++) {
      const line = state.doc.line(n);
      const m = /^#{1,6}(\s+|$)/.exec(line.text);
      const curLen = m ? m[0].length : 0;
      const want = `${'#'.repeat(level)} `;
      if (curLen === want.length) continue; // 已是该级别：取消
      changes.push({ from: line.from, to: line.from + curLen, insert: want });
      if (line.number === first) deltaBefore += want.length - curLen;
    }
    if (changes.length === 0) {
      // 全部已是目标级别 → 移除标题标记
      for (let n = first; n <= last; n++) {
        const line = state.doc.line(n);
        const m = /^#{1,6}(\s+|$)/.exec(line.text);
        if (m) {
          changes.push({ from: line.from, to: line.from + m[0].length, insert: '' });
          if (line.number === first) deltaBefore -= m[0].length;
        }
      }
    }
    if (changes.length === 0) return false;
    const anchor = Math.max(0, Math.min(state.doc.length + deltaBefore, range.anchor + deltaBefore));
    view.dispatch({ changes, selection: { anchor } });
    view.focus();
    return true;
  };
}

/** 行内包裹切换（粗体/斜体/行内代码）。 */
function toggleWrap(marker: string, placeholder: string): Cmd {
  return (view: EditorView) => {
    if (readOnly(view)) return false;
    const { state } = view;
    const range = state.selection.main;
    const text = state.sliceDoc(range.from, range.to);
    if (range.empty) {
      view.dispatch({
        changes: { from: range.from, to: range.to, insert: marker + placeholder + marker },
        selection: { anchor: range.from + marker.length, head: range.from + marker.length + placeholder.length },
      });
      view.focus();
      return true;
    }
    const before = state.sliceDoc(Math.max(0, range.from - marker.length), range.from);
    const after = state.sliceDoc(range.to, Math.min(state.doc.length, range.to + marker.length));
    if (before === marker && after === marker) {
      view.dispatch({
        changes: [
          { from: range.from - marker.length, to: range.from, insert: '' },
          { from: range.to, to: range.to + marker.length, insert: '' },
        ],
        selection: { anchor: range.from - marker.length, head: range.to - marker.length },
      });
      view.focus();
      return true;
    }
    if (text.startsWith(marker) && text.endsWith(marker) && text.length >= marker.length * 2) {
      const inner = text.slice(marker.length, text.length - marker.length);
      view.dispatch({
        changes: { from: range.from, to: range.to, insert: inner },
        selection: { anchor: range.from, head: range.from + inner.length },
      });
      view.focus();
      return true;
    }
    view.dispatch({
      changes: { from: range.from, to: range.to, insert: marker + text + marker },
      selection: { anchor: range.from + marker.length, head: range.from + marker.length + text.length },
    });
    view.focus();
    return true;
  };
}

export const toggleBold = toggleWrap('**', '粗体文本');
export const toggleItalic = toggleWrap('*', '斜体文本');
export const toggleInlineCode = toggleWrap('`', '代码');
export const toggleBlockquote = toggleLinePrefix('> ', /^\s*>\s?/);
export const toggleBulletList = toggleLinePrefix('- ', /^\s*-\s+/);
export const toggleTaskList = toggleLinePrefix('- [ ] ', /^\s*-\s\[( |x)\]\s+/);
export const heading1 = setHeading(1);
export const heading2 = setHeading(2);
export const heading3 = setHeading(3);

/** 插入链接：选中文本作为链接文字，光标落在 URL 处。 */
export const insertLink: Cmd = (view) => {
  if (readOnly(view)) return false;
  const { state } = view;
  const range = state.selection.main;
  const text = state.sliceDoc(range.from, range.to) || '链接文本';
  const urlStart = range.from + text.length + 3;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert: `[${text}](https://)` },
    selection: { anchor: urlStart, head: urlStart + 8 },
  });
  view.focus();
  return true;
};

/** 围栏代码块包裹。 */
export const toggleCodeBlock: Cmd = (view) => {
  if (readOnly(view)) return false;
  const { state } = view;
  const range = state.selection.main;
  const first = state.doc.lineAt(range.from);
  const last = state.doc.lineAt(range.to);
  const body = state.sliceDoc(first.from, last.to);
  const insert = `\`\`\`\n${body}\n\`\`\`\n`;
  view.dispatch({
    changes: { from: first.from, to: last.to, insert },
    selection: { anchor: first.from + 4 },
  });
  view.focus();
  return true;
};
