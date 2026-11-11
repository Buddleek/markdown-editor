import { syntaxTree } from '@codemirror/language';
import { EditorState, StateField, type Extension, type Range } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, WidgetType } from '@codemirror/view';
import type { ResolvedTheme } from '@md/ui';
import { renderMermaid } from '../lib/mermaid.js';
import { attachPendingImagePlaceholders } from '../lib/remote-images.js';

/**
 * 实时渲染（Typora 风格，计划书 2.3 / NEXT-01；2026-10-15 起为唯一编辑视图）。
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
  /** 当前主题：mermaid 图表按主题缓存/重渲染（R05）。 */
  theme: ResolvedTheme;
  /** 表格里的已消毒链接使用编辑器统一的导航策略。 */
  openLink?: (url: string) => void;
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
// CodeMirror 可将旧 DOM 交给 eq 相等的新 Widget 实例，生命周期必须按 DOM 追踪。
const destroyedWidgets = new WeakSet<HTMLElement>();

class TableWidget extends WidgetType {
  /** 源码各行长度缓存：点击换算用（source 与文档切片恒等） */
  private readonly lineLengths: number[];

  constructor(
    private readonly source: string,
    private readonly render: (md: string) => Promise<string>,
    private readonly resolve: LivePreviewConfig['resolveAsset'],
    private readonly openLink: LivePreviewConfig['openLink'],
  ) {
    super();
    this.lineLengths = source.split('\n').map((l) => l.length);
  }
  override eq(other: TableWidget) {
    return other.source === this.source && other.render === this.render && other.resolve === this.resolve && other.openLink === this.openLink;
  }
  override toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-md-table';
    // 点击 → 表内对应源码行：CM 对块替换区域内部的默认坐标映射不可靠
    // （未聚焦时首击不进入、命中行偏移一行），由部件自管入口保证
    // 「点哪行进哪行」。只读文档不进入编辑态，交给 CM 的默认定位。
    // Shift/多重点击不接管：保留 CM 原生的选区扩展语义。
    wrap.addEventListener('mousedown', (e) => {
      if ((e.target as Element).closest('a, button')) {
        e.stopPropagation();
        return;
      }
      if (e.button !== 0 || e.shiftKey || e.detail !== 1 || view.state.readOnly) return;
      const from = view.posAtDOM(wrap, 0);
      const lineCount = this.lineLengths.length;
      // 几何换算：以真实 <tr> 的纵向边界定位行（含表头），夹取到表内
      let lineIdx = 0; // 顶部 padding 等未命中任何行时落表头
      const rows = wrap.querySelectorAll('tr');
      rows.forEach((tr, i) => {
        if (e.clientY >= tr.getBoundingClientRect().top) {
          lineIdx = Math.min(lineCount - 1, i === 0 ? 0 : i + 1); // 第 0 行是表头，源码第 1 行是分隔行
        }
      });
      let anchor = from;
      for (let i = 0; i < lineIdx; i++) anchor += this.lineLengths[i]! + 1;
      e.preventDefault();
      e.stopPropagation();
      view.dispatch({ selection: { anchor }, scrollIntoView: true });
      view.focus();
    });
    wrap.addEventListener('click', (e) => {
      const anchor = (e.target as Element).closest<HTMLAnchorElement>('a[href]');
      if (!anchor) return;
      e.preventDefault();
      e.stopPropagation();
      this.openLink?.(anchor.getAttribute('href')!);
    });
    // template 内容不发起图片请求；先移除所有 src，再按网络授权/工作区附件解析。
    const apply = (html: string) => {
      if (destroyedWidgets.has(wrap)) return;
      const template = document.createElement('template');
      template.innerHTML = html;
      const localImages: Array<{ img: HTMLImageElement; src: string }> = [];
      for (const img of template.content.querySelectorAll('img')) {
        const src = img.getAttribute('src') ?? '';
        img.removeAttribute('src');
        if (/^(https?:)?\/\//i.test(src)) img.setAttribute('data-md-src', src);
        else if (/^(data|blob):/i.test(src)) img.src = src;
        else if (src) localImages.push({ img, src });
      }
      wrap.replaceChildren(template.content);
      attachPendingImagePlaceholders(wrap);
      for (const { img, src } of localImages) {
        void this.resolve(src).then((url) => {
          if (destroyedWidgets.has(wrap)) return;
          if (url) img.src = url;
          else img.replaceWith(document.createTextNode(`附件缺失：${img.alt || src}`));
        }).catch(() => {
          if (!destroyedWidgets.has(wrap)) img.replaceWith(document.createTextNode(`附件缺失：${img.alt || src}`));
        });
      }
      view.requestMeasure();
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
      }).catch(() => {
        if (!destroyedWidgets.has(wrap)) wrap.textContent = this.source;
      });
    }
    return wrap;
  }
  override ignoreEvent(event: Event) {
    return event.type === 'mousedown' && !((event as MouseEvent).shiftKey || (event as MouseEvent).detail > 1);
  }
  override destroy(dom: HTMLElement) { destroyedWidgets.add(dom); }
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
    return other.src === this.src && other.alt === this.alt && other.resolve === this.resolve;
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
      // 阻止 mousedown 冒泡到编辑器：否则光标会先移入本块触发"回退源码"，
      // widget 被卸载，click 永远到不了按钮（与 TaskWidget 的 ignoreEvent 同因）
      btn.addEventListener('mousedown', (e) => e.stopPropagation());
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
        if (destroyedWidgets.has(wrap)) return;
        if (url) img.src = url;
        else {
          img.remove();
          const miss = document.createElement('span');
          miss.className = 'cm-md-image-missing';
          miss.textContent = `附件缺失：${this.alt || this.src}`;
          wrap.appendChild(miss);
        }
      }).catch(() => {
        if (!destroyedWidgets.has(wrap)) wrap.textContent = `附件缺失：${this.alt || this.src}`;
      });
    }
    return wrap;
  }
  override ignoreEvent() {
    return false; // 点击 → 光标进入 → 显示源码可编辑
  }
  override destroy(dom: HTMLElement) { destroyedWidgets.add(dom); }
}

class MermaidWidget extends WidgetType {
  constructor(
    private readonly source: string,
    private readonly theme: ResolvedTheme,
  ) {
    super();
  }
  override eq(other: MermaidWidget) {
    return other.source === this.source && other.theme === this.theme;
  }
  override toDOM(view: EditorView) {
    const holder = document.createElement('div');
    holder.className = 'mermaid-diagram';
    holder.setAttribute('role', 'img');
    holder.setAttribute('aria-label', 'Mermaid 图表');
    holder.setAttribute('data-md-src', this.source); // R05：保留图源供主题重渲染
    // 与 TableWidget 同因：块替换区域的默认坐标映射不可靠，点击自管——
    // 光标进入图表源码块（围栏行），回退源码编辑。Shift/多重点击不接管。
    holder.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.shiftKey || e.detail !== 1 || view.state.readOnly) return;
      e.preventDefault();
      e.stopPropagation();
      view.dispatch({ selection: { anchor: view.posAtDOM(holder, 0) }, scrollIntoView: true });
      view.focus();
    });
    void renderMermaid(this.source, this.theme).then(
      (svg) => {
        if (!holder.isConnected) return;
        holder.innerHTML = svg; // mermaid 自产 SVG（strict 模式已消毒）
      },
      () => {
        if (!holder.isConnected) return;
        // 渲染失败降级为可读源码 + 错误提示，不阻塞其余内容
        holder.className = 'mermaid-error';
        holder.removeAttribute('data-md-src');
        const label = document.createElement('span');
        label.textContent = '图表无法渲染（语法错误或不受支持）：';
        const code = document.createElement('code');
        code.textContent = this.source;
        holder.append(label, code);
      },
    );
    return holder;
  }
  override ignoreEvent(event: Event) {
    return event.type === 'mousedown' && !((event as MouseEvent).shiftKey || (event as MouseEvent).detail > 1);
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
  // CM6 约束：文档末尾的换行符不得被块替换覆盖，否则光标会被弹回、
  // 块又立即回到源码态（R05 围栏在文末时复现）。仅在后面还有内容时吞掉换行。
  const includeBreak = line.to + 1 < doc.length && doc.sliceString(line.to, line.to + 1) === '\n';
  return line.to + (includeBreak ? 1 : 0);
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
  // alt 位于 ![ 和 ] 之间，不能从 URL 开括号向前取（] 与 ( 之间通常为空）。
  const imageAltText = (node: { getChildren(name: string): Array<{ from: number; to: number }> }): string => {
    const marks = node.getChildren('LinkMark');
    const open = marks.find((m) => doc.sliceString(m.from, m.to) === '![');
    const close = marks.find((m) => doc.sliceString(m.from, m.to).startsWith(']'));
    return open && close ? doc.sliceString(open.to, close.from) : '';
  };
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
      // @lezer/markdown 的 URL 子节点名为 URL；alt 是 '](' 标记之前的内联文本
      //（无包装节点），按标记序列定位。
      if (name === 'Image') {
        if (isActive(from, to)) return;
        const srcNode = node.node.getChild('URL');
        if (!srcNode) return; // 未处理的引用式图片保留原文。
        const src = srcNode ? doc.sliceString(srcNode.from, srcNode.to) : '';
        const alt = imageAltText(node.node);
        const clean = src.replace(/^<|>$/g, '');
        decos.push({ from, to, value: Decoration.replace({ widget: new ImageWidget(clean, alt, config.resolveAsset) }) });
        return false; // 不下钻
      }
      if (name === 'Autolink' || (name === 'URL' && !['Link', 'Image', 'LinkReference'].includes(node.node.parent?.name ?? ''))) {
        if (isActive(from, to)) return false;
        decos.push({ from, to, value: LINK_TEXT });
        for (const m of node.node.getChildren('LinkMark')) decos.push({ from: m.from, to: m.to, value: HIDDEN });
        return false; // 自动链接的 URL 是可见文字，不隐藏。
      }
      if (name === 'Link') {
        if (isActive(from, to)) return;
        if (!node.node.getChild('URL')) return;
        decos.push({ from, to, value: LINK_TEXT });
        for (const m of node.node.getChildren('LinkMark')) decos.push({ from: m.from, to: m.to, value: HIDDEN });
        const url = node.node.getChild('URL');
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

        // mermaid 图表：整块替换为成品图表（懒加载 + strict 消毒，见 lib/mermaid.ts）
        const info = node.node.getChild('CodeInfo');
        if (info && doc.sliceString(info.from, info.to).trim().toLowerCase() === 'mermaid') {
          const inner = last - 1 >= first + 1 ? doc.sliceString(doc.line(first + 1).from, doc.line(last - 1).to) : '';
          decos.push({
            from,
            to: lineEndWithBreak(doc, last),
            value: Decoration.replace({ block: true, widget: new MermaidWidget(inner, config.theme) }),
          });
          return;
        }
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
        // 同 lineEndWithBreak：文档末尾换行不可被块替换覆盖
        const end = to + (to + 1 < doc.length && doc.sliceString(to, to + 1) === '\n' ? 1 : 0);
        decos.push({
          from,
          to: end,
          value: Decoration.replace({
            block: true,
            widget: new TableWidget(doc.sliceString(from, to), config.renderFragment, config.resolveAsset, config.openLink),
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

/** 从链接 URL 原文中取出地址：剥 <> 包裹与标题部分（`url "title"` / `<url>` / `'url'`）。 */
function parseLinkUrl(raw: string): string {
  let s = raw.trim();
  if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim();
  const m = s.match(/^(?:"([^"]*)"|'([^']*)'|\S+)/);
  return m ? (m[1] ?? m[2] ?? m[0]) : s;
}

/**
 * 渲染态块的点击接管位置：pos 落在某个「当前为渲染态」的块替换范围
 * （围栏代码、分割线；表格/mermaid 由部件自管不冒泡）内时返回应定位的
 * 文档位置，否则返回 null（交给 CM 自然处理）。
 *
 * 必须接管的原因：块翻转改变布局，而 CM 的 MouseSelection 在 mouseup
 * （即使鼠标未移动）会用 mousedown 的旧坐标重映射位置（select(lastEvent)），
 * 落点偏移一行；文档位置则不受翻转影响，翻转前一次定位即精准。
 */
export function renderedBlockClickPos(state: EditorState, pos: number): number | null {
  const BLOCK_NODES = new Set(['FencedCode', 'Table', 'HorizontalRule']);
  let node = syntaxTree(state).resolveInner(pos, -1);
  while (node && !BLOCK_NODES.has(node.name)) {
    if (!node.parent || node.name === 'Document') return null;
    node = node.parent;
  }
  if (!node) return null;
  const doc = state.doc;
  const first = doc.lineAt(node.from).number;
  const last = doc.lineAt(Math.max(node.from, node.to - 1)).number;
  // 已是源码态（选区与块行重叠）→ 无翻转发生，CM 映射本就精确
  for (const r of state.selection.ranges) {
    const a = doc.lineAt(Math.min(r.anchor, r.head)).number;
    const b = doc.lineAt(Math.max(r.anchor, r.head)).number;
    if (a <= last && b >= first) return null;
  }
  return Math.min(Math.max(pos, node.from), Math.max(node.from, node.to - 1));
}

/**
 * 点击位置若存在「已渲染形态」的链接（该行不在选区内、非图片）则返回其 URL，
 * 供编辑器 mousedown 做链接导航；源码形态返回 null（走正常光标定位）。
 * 口径与装饰层的 isActive 一致：行级选区重叠即视为源码态。
 */
export function renderedLinkUrlAt(state: EditorState, pos: number): string | null {
  let node = syntaxTree(state).resolveInner(pos, -1);
  while (node && node.name !== 'Link' && node.name !== 'Autolink' && node.name !== 'URL') {
    if (!node.parent || node.name === 'Image' || node.name === 'Document') return null;
    node = node.parent;
  }
  // 内联目的地归属父链接；图片中的 URL 永远不参与导航。
  if (node.name === 'URL' && (node.parent?.name === 'Image' || node.parent?.name === 'LinkReference')) return null;
  if (node.name === 'URL' && (node.parent?.name === 'Link' || node.parent?.name === 'Autolink')) node = node.parent;
  const doc = state.doc;
  const line = doc.lineAt(node.from).number;
  for (const r of state.selection.ranges) {
    if (
      doc.lineAt(Math.min(r.anchor, r.head)).number <= line &&
      line <= doc.lineAt(Math.max(r.anchor, r.head)).number
    ) {
      return null;
    }
  }
  const urlNode = node.name === 'URL' ? node.node : node.node.getChild('URL');
  if (!urlNode) return null;
  const url = parseLinkUrl(doc.sliceString(urlNode.from, urlNode.to));
  if ((node.name === 'URL' || node.name === 'Autolink') && !/^[a-z][a-z0-9+.-]*:/i.test(url)) {
    if (url.startsWith('www.')) return `https://${url}`;
    if (url.includes('@')) return `mailto:${url}`;
  }
  return url;
}

/** 创建实时渲染扩展（唯一编辑视图的渲染层）。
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
