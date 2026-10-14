import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const r = (p: string) => resolve(import.meta.dirname, p);

// 源码别名：开发/构建直接消费各包 src，无需先构建 dist
const aliases = Object.fromEntries(
  [
    'storage-contracts',
    'editor-core',
    'workspace-core',
    'markdown-renderer',
    'search-core',
    'storage-browser',
    'storage-native',
    'sync-core',
    'ui',
  ].map((name) => [`@md/${name}`, r(`../../packages/${name}/src`)]),
);

/**
 * 生产构建注入严格 CSP（发布清单 7.2；dev 模式不受影响——HMR 需要的内联脚本
 * 不会出现在产物中）。说明：
 * - KaTeX 字体与全部资源同源（'self'）；mermaid/katex 产生内联 style 属性 →
 *   style-src 保留 'unsafe-inline'（脚本仍严格 self）；
 * - mermaid v11 可能使用 blob worker；图片允许 data/blob（附件预览）与 http(s)（用户
 *   点击"本次加载"后的显式授权加载——授权前拦截由字符串级中和保证，R12）；
 * - ipc: 为 Tauri 2 桌面容器复用本构建产物时的 IPC 通道（Web 部署无副作用）；
 * - connect-src 放行 http(s)：同步服务器是用户自部署、任意主机/端口（设置页
 *   配置），静态 CSP 无法枚举。脚本仍严格 'self'；网络内容本就按不可信处理
 *   （图片已放行 http(s)），不构成额外脚本面。
 */
const cspPlugin: Plugin = {
  name: 'inject-csp',
  apply: 'build',
  transformIndexHtml(html) {
    const csp = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https: http:",
      "font-src 'self' data:",
      "connect-src 'self' ipc: http://ipc.localhost http: https:",
      "media-src 'self' blob:",
      "worker-src 'self' blob:",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
    ].join('; ');
    return html.replace(
      '<head>',
      `<head>\n    <meta http-equiv="Content-Security-Policy" content="${csp}" />`,
    );
  },
};

export default defineConfig({
  base: './',
  plugins: [react(), cspPlugin],
  resolve: { alias: aliases },
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    target: 'es2022',
    sourcemap: true,
  },
});
