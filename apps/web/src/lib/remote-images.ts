/**
 * 远程图片授权策略的统一入口（CR06 / R04）：
 * 预览面板与实时渲染（含表格成品 HTML）都必须走同一管线——
 * 字符串层先把远程 src 中和为 data-md-src（入 DOM 前不产生任何请求），
 * DOM 层再把占位符替换进去，用户点击「本次加载」才真正发起请求。
 */

/** 字符串级中和：远程 <img> 的 src 改写为 data-md-src。 */
export function neutralizeRemoteImages(html: string): string {
  return html.replace(/<img\b[^>]*>/gi, (tag) =>
    tag.replace(/\ssrc=(["'])((?:https?:)?\/\/[^"']*)\1/i, (_m, quote: string, url: string) => ` data-md-src=${quote}${url}${quote}`),
  );
}

/** 远程图片占位符（R04）：img 无 src 挂载；点击「本次加载」后才设置 src。 */
export function attachRemoteImagePlaceholder(img: HTMLImageElement): void {
  const src = img.getAttribute('data-md-src');
  if (!src) return;
  img.removeAttribute('data-md-src');
  img.setAttribute('data-md-pending', src);
  const placeholder = document.createElement('span');
  placeholder.className = 'img-blocked';
  const label = document.createElement('span');
  label.textContent = '网络图片已拦截';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = '本次加载';
  // 在编辑器部件中先阻止光标定位，否则 mousedown 会卸载按钮，click 无法到达。
  btn.addEventListener('mousedown', (e) => e.stopPropagation());
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    img.src = src;
    placeholder.replaceWith(img);
  });
  placeholder.append(label, btn);
  img.replaceWith(placeholder);
}

/** 对容器内全部已中和的远程图片挂占位符（CR06：含实时表格的成品 HTML）。 */
export function attachPendingImagePlaceholders(root: HTMLElement): void {
  for (const img of Array.from(root.querySelectorAll<HTMLImageElement>('img[data-md-src]'))) {
    attachRemoteImagePlaceholder(img);
  }
}
