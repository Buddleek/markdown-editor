import { syntaxTree } from '@codemirror/language';
import { EditorState, StateField, type Extension, type Range } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, WidgetType } from '@codemirror/view';
import { attachPendingImagePlaceholders, neutralizeRemoteImages } from '../lib/remote-images.js';

/**
 * 实时渲染（Typora 风格的"有限即时预览"，计划书 2.3 / NEXT-01）。
 *
 * 实现约束（ADR-0001）：这是 CodeMirror 6 的**装饰层**——只隐藏标记、添加样式，
 * 不修改文档，不存在第二份富文本正文模型；撤销/输入法/保存链路全部不受影响。
 * 行为：光标所在的块回退为源码（"编辑处显示语法"），其余块渲染成品；
 * 未识别的语法（自定义容器、公式等）保持原样显示，绝不清洗。
 */

export interface LivePreviewConfig {
  /** 解析工作区内相对路径（如 assets/<hash>.png）为可显示 URL；找不到返回 null。 */
  resolveAsset: (path: string) => Promise<string | null>;
  /** 渲染 Markdown 片段为消毒 HTML（用于表格块的成品展示）。 */
  renderFragment: (markdown: string) => Promise<string>;
}

// ---------- 装饰常量 ----------

const markDeco = (cls: string) => Decoration.mark({ class: cls });
const HIDDEN = Decoration.replace({});

const HEADING_MARK: Record<string, Decoration> = {
  ATXHeading1: markDeco('cm-md-h1'),
  ATXHeading2: markDeco('cm-md-h2'),
  ATXHeading3: markDeco('cm-md-h3'),
  ATXHeading4: markDeco('cm-md-h4'),
  ATXHeading5: markDeco('cm-md-h5'),
  ATXHeading6: markDeco('cm-md-h6'),
  SetextHeading1: markDeco('cm-md-h1'),
  SetextHeading2: markDeco('cm-md-h2'),
};
const HEADING_LINE: Record<string, Decoration> = {
  ATXHeading1: Decoration.line({ class: 'cm-md-heading-line cm-md-h1-line' }),
  ATXHeading2: Decoration.line({ class: 'cm-md-heading-line cm-md-h2-line' }),
  ATXHeading3: Decoration.line({ class: 'cm-md-heading-line cm-md-h3-line' }),
  ATXHeading4: Decoration.line({ class: 'cm-md-heading-line cm-md-h4-line' }),
  ATXHeading5: Decoration.line({ class: 'cm-md-heading-line cm-md-h5-line' }),
  ATXHeading6: Decoration.line({ class: 'cm-md-heading-line cm-md-h6-line' }),
  SetextHeading1: Decoration.line({ class: 'cm-md-heading-line cm-md-h1-line' }),
  SetextHeading2: Decoration.line({ class: 'cm-md-heading-line cm-md-h2-line' }),
};

const STRONG = markDeco('cm-md-strong');
const EM = markDeco('cm-md-em');
const STRIKE = markDeco('cm-md-strike');
const INLINE_CODE = markDeco('cm-md-inlinecode');
const LINK_TEXT = markDeco('cm-md-link-text');
const OLIST_MARK = markDeco('cm-md-olistmark');
const QUOTE_LINE = Decoration.line({ class: 'cm-md-quote-line' });
const CODE_LINE = Decoration.line({ class: 'cm-md-codeline' });

// ---------- 小部件 ----------

/** 表格成品 HTML 缓存（按源文本键控；上限防爆内存）。 */
const tableHtmlCache = new Map<string, string>();

class TableWidget extends WidgetType {
  constructor(
    private readonly source: string,
    private readonly render: (md: string) => Promise<string>,
  ) {
    super();
  }
  override eq(other: TableWidget) {
    return other.source === this.source;
  }
  override toDOM() {
    const wrap = document.createElement('div');
    wrap.className = 'cm-md-table';
    // CR06：成品 HTML 进 DOM 前统一执行远程图片中和 + 授权占位
    //（缓存命中与首次渲染同一路径），与预览面板策略一致
    const apply = (html: string) => {
      wrap.innerHTML = neutralizeRemoteImages(html);
      attachPendingImagePlaceholders(wrap);
    };
    const cached = tableHtmlCache.get(this.source);
    if (cached) {
      apply(cached); // 来自消毒管线的输出（@md/markdown-renderer）
    } else {
      wrap.textContent = '表格';
      void this.render(this.source).then((html) => {
        if (tableHtmlCache.size > 50) tableHtmlCache.clear();
        tableHtmlCache.set(this.source, html);
        apply(html);
      });
    }
    return wrap;
  }
  override ignoreEvent() {
    return false; // 点击表格 → 光标进入 → 回退源码编辑
  }
}

class ImageWidget extends WidgetType {
  constructor(
    private readonly src: string,
    private readonly alt: string,
    private readonly resolve: (p: string) => Promise<string | null>,
  ) {
    super();
  }
  override eq(other: ImageWidget) {
    return other.src === this.src && other.alt === this.alt;
  }
  override toDOM() {
    const wrap = document.createElement('span');
    wrap.className = 'cm-md-image';
    const img = document.createElement('img');
    img.alt = this.alt;
    wrap.appendChild(img);
    if (/^(https?:)?\/\//i.test(this.src)) {
      // 网络图片默认不自动加载（与预览策略一致）：占位 + 本次加载
      img.removeAttribute('src');
      const tip = document.createElement('span');
      tip.className = 'cm-md-image-tip';
      tip.textContent = '网络图片已拦截';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '本次加载';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        img.src = this.src;
        tip.remove();
        btn.remove();
      });
      wrap.append(tip, btn);
    } else if (/^(data|blob):/i.test(this.src)) {
      img.src = this.src;
    } else {
      void this.resolve(this.src).then((url) => {
        if (url) img.src = url;
        else {
          img.remove();
          const miss = document.createElement('span');
          miss.className = 'cm-md-image-missing';
          miss.textContent = `附件缺失：${this.alt || this.src}`;
          wrap.appendChild(miss);
        }
      });
    }
    return wrap;
  }
  override ignoreEvent() {
    return false; // 点击 → 光标进入 → 显示源码可编辑
  }
}

class TaskWidget extends WidgetType {
  constructor(
    private readonly checked: boolean,
    private readonly from: number,
    private readonly len: number,
  ) {
    super();
  }
  override eq(other: TaskWidget) {
    return other.checked === this.checked && other.from === this.from;
  }
  override toDOM(view: EditorView) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'cm-md-task';
    box.checked = this.checked;
    box.setAttribute('aria-label', this.checked ? '已完成任务' : '未完成任务');
    box.addEventListener('change', () => {
      // 只读文档（非 UTF-8）拒绝程序化修改：dispatch 会绕过 readOnly 的
      // 键入拦截，改回去防止 1 秒后自动保存把原文件写坏
      if (view.state.readOnly) {
        box.checked = this.checked;
        return;
      }
      view.dispatch({
        changes: {
          from: this.from,
          to: this.from + this.len,
          insert: this.checked ? '[ ]' : '[x]',
        },
      });
    });
    return box;
  }
  override ignoreEvent(event: Event) {
    // 阻止编辑器把点击当作定位光标（否则复选框会立刻消失）
    return event.type === 'mousedown' || event.type === 'mouseup' || event.type === 'click';
  }
}

class BulletWidget extends WidgetType {
  override eq(other: BulletWidget) {
    return true;
  }
  override toDOM() {
    const dot = document.createElement('span');
    dot.className = 'cm-md-bullet';
    dot.textContent = '•';
    return dot;
  }
}

class HrWidget extends WidgetType {
  override eq() {
    return true;
  }
  override toDOM() {
    const hr = document.createElement('hr');
    hr.className = 'cm-md-hr-widget';
    return hr;
  }
}

// ---------- 构建装饰 ----------

/** 标记后的空格一并隐藏，避免渲染后残留缩进。 */
function hideMarkWithSpace(doc: import('@codemirror/state').Text, from: number, to: number): { from: number; to: number } {
  let end = to;
  if (doc.sliceString(end, end + 1) === ' ') end += 1;
  return { from, to: end };
}

function lineEndWithBreak(doc: import('@codemirror/state').Text, lineNumber: number): number {
  const line = doc.line(lineNumber);
  return line.to + (doc.sliceString(line.to, line.to + 1) === '\n' ? 1 : 0);
}

function buildDecorations(state: EditorState, config: LivePreviewConfig): DecorationSet {
  const doc = state.doc;
  const decos: Range<Decoration>[] = [];

  // 选中行内的块保持源码（"编辑处显示语法"）
  const selLines: Array<[number, number]> = state.selection.ranges.map((r) => [
    doc.lineAt(Math.min(r.anchor, r.head)).number,
    doc.lineAt(Math.max(r.anchor, r.head)).number,
  ]);
  const isActive = (from: number, to: number): boolean => {
    const l1 = doc.lineAt(from).number;
    const l2 = doc.lineAt(Math.max(from, to - 1 < from ? to : to - 1)).number;
    return selLines.some(([a, b]) => l1 <= b && l2 >= a);
  };

  const tree = syntaxTree(state);
  tree.iterate({
    from: 0,
    to: doc.length,
    enter: (node) => {
      const { from, to } = node;
      const name = node.name;

      // ---- 标题 ----
      if (HEADING_MARK[name]) {
        if (isActive(from, to)) return;
        decos.push({ from: doc.lineAt(from).from, to: doc.lineAt(from).from, value: HEADING_LINE[name] });
        decos.push({ from, to, value: HEADING_MARK[name] });
        const mark = node.node.getChild('HeaderMark');
        if (mark) {
          if (name.startsWith('Setext')) {
            // 下划线整行隐藏
            decos.push({ from: doc.lineAt(mark.from).from, to: lineEndWithBreak(doc, doc.lineAt(mark.from).number), value: Decoration.replace({ block: true }) });
          } else {
            const range = hideMarkWithSpace(doc, mark.from, mark.to);
            decos.push({ ...range, value: HIDDEN });
          }
        }
        return;
      }

      // ---- 行内强调 ----
      if (name === 'StrongEmphasis') {
        if (!isActive(from, to)) {
          decos.push({ from, to, value: STRONG });
          for (const m of node.node.getChildren('EmphasisMark')) decos.push({ from: m.from, to: m.to, value: HIDDEN });
        }
        return;
      }
      if (name === 'Emphasis') {
        if (!isActive(from, to)) {
          decos.push({ from, to, value: EM });
          for (const m of node.node.getChildren('EmphasisMark')) decos.push({ from: m.from, to: m.to, value: HIDDEN });
        }
        return;
      }
      if (name === 'Strikethrough' || name === 'StrikeThrough') {
        if (!isActive(from, to)) {
          decos.push({ from, to, value: STRIKE });
          for (const m of node.node.getChildren('StrikethroughMark')) decos.push({ from: m.from, to: m.to, value: HIDDEN });
        }
        return;
      }
      if (name === 'InlineCode') {
        if (!isActive(from, to)) {
          decos.push({ from, to, value: INLINE_CODE });
          for (const m of node.node.getChildren('CodeMark')) decos.push({ from: m.from, to: m.to, value: HIDDEN });
        }
        return;
      }

      // ---- 链接与图片 ----
      if (name === 'Image') {
        if (isActive(from, to)) return;
        const srcNode = node.node.getChild('LinkURL');
        const label = node.node.getChild('LinkLabel');
        const src = srcNode ? doc.sliceString(srcNode.from, srcNode.to) : '';
        const alt = label ? doc.sliceString(label.from, label.to) : '';
        const clean = src.replace(/^<|>$/g, '');
        decos.push({ from, to, value: Decoration.replace({ widget: new ImageWidget(clean, alt, config.resolveAsset) }) });
        return false; // 不下钻
      }
      if (name === 'Link' || name === 'AutoLink') {
        if (isActive(from, to)) return;
        decos.push({ from, to, value: LINK_TEXT });
        for (const m of node.node.getChildren('LinkMark')) decos.push({ from: m.from, to: m.to, value: HIDDEN });
        const url = node.node.getChild('LinkURL');
        if (url) decos.push({ from: url.from, to: url.to, value: HIDDEN });
        return;
      }

      // ---- 引用块 ----
      if (name === 'Blockquote') {
        if (isActive(from, to)) return;
        const first = doc.lineAt(from).number;
        const last = doc.lineAt(Math.max(from, to - 1)).number;
        for (let n = first; n <= last; n++) {
          decos.push({ from: doc.line(n).from, to: doc.line(n).from, value: QUOTE_LINE });
        }
        for (const m of node.node.getChildren('QuoteMark')) {
          decos.push({ ...hideMarkWithSpace(doc, m.from, m.to), value: HIDDEN });
        }
        return;
      }

      // ---- 列表 ----
      if (name === 'ListMark') {
        if (isActive(from, to)) return;
        const text = doc.sliceString(from, to);
        if (/^\d/.test(text)) {
          decos.push({ from, to, value: OLIST_MARK });
        } else {
          decos.push({ ...hideMarkWithSpace(doc, from, to), value: HIDDEN });
          decos.push({ from, to: from, value: Decoration.replace({ widget: new BulletWidget() }) });
        }
        return;
      }
      if (name === 'TaskMarker') {
        if (isActive(from, to)) return;
        const text = doc.sliceString(from, to).toLowerCase();
        decos.push({
          from,
          to,
          value: Decoration.replace({ widget: new TaskWidget(text.includes('x'), from, to - from) }),
        });
        return;
      }

      // ---- 代码块 ----
      if (name === 'FencedCode') {
        if (isActive(from, to)) return;
        const first = doc.lineAt(from).number;
        const last = doc.lineAt(Math.max(from, to - 1)).number;
        for (let n = first + 1; n <= last - 1; n++) {
          decos.push({ from: doc.line(n).from, to: doc.line(n).from, value: CODE_LINE });
        }
        const marks = node.node.getChildren('CodeMark');
        if (marks.length > 0) {
          const open = marks[0]!;
          decos.push({
            from: doc.lineAt(open.from).from,
            to: lineEndWithBreak(doc, doc.lineAt(open.from).number),
            value: Decoration.replace({ block: true }),
          });
          const close = marks[marks.length - 1]!;
          if (close !== open) {
            decos.push({
              from: doc.lineAt(close.from).from,
              to: lineEndWithBreak(doc, doc.lineAt(close.from).number),
              value: Decoration.replace({ block: true }),
            });
          }
        }
        return;
      }
      if (name === 'CodeBlock') {
        if (isActive(from, to)) return;
        const first = doc.lineAt(from).number;
        const last = doc.lineAt(Math.max(from, to - 1)).number;
        for (let n = first; n <= last; n++) decos.push({ from: doc.line(n).from, to: doc.line(n).from, value: CODE_LINE });
        return;
      }

      // ---- 表格（成品展示，点击回到源码）----
      if (name === 'Table') {
        if (isActive(from, to)) return;
        const end = to + (doc.sliceString(to, to + 1) === '\n' ? 1 : 0);
        decos.push({
          from,
          to: end,
          value: Decoration.replace({
            block: true,
            widget: new TableWidget(doc.sliceString(from, to), config.renderFragment),
          }),
        });
        return false;
      }

      // ---- 分割线 ----
      if (name === 'HorizontalRule') {
        if (isActive(from, to)) return;
        decos.push({
          from,
          to: lineEndWithBreak(doc, doc.lineAt(from).number),
          value: Decoration.replace({ block: true, widget: new HrWidget() }),
        });
        return;
      }
    },
  });

  return Decoration.set(decos, true);
}

/** 创建实时渲染扩展（仅在"实时"视图模式下启用）。
 *  块级装饰必须经 StateField 提供：插件（ViewPlugin）提供的装饰不允许块级替换。 */
export function createLivePreview(config: LivePreviewConfig): Extension {
  return StateField.define<DecorationSet>({
    create: (state) => buildDecorations(state, config),
    update(value, tr) {
      // 文档或选区变化即重建（光标进出块会切换"源码/成品"形态）
      if (tr.docChanged || tr.selection) return buildDecorations(tr.state, config);
      return value.map(tr.changes);
    },
    provide: (field) => EditorView.decorations.from(field),
  });
}
