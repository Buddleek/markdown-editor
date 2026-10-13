import { createRoot } from 'react-dom/client';
import './styles.css';
import 'katex/dist/katex.min.css';
import { ThemeProvider, ToastProvider } from '@md/ui';
import { applySettings, loadSettings } from './lib/settings.js';
import { WorkspaceProvider } from './state/workspace.js';
import { App } from './App.js';

const container = document.getElementById('root');
if (!container) throw new Error('找不到 #root 挂载点');

// 启动即应用持久化的字号/行距偏好（主题由 ThemeProvider 自行恢复）
applySettings(loadSettings());

createRoot(container).render(
  <ThemeProvider>
    <ToastProvider>
      <WorkspaceProvider>
        <App />
      </WorkspaceProvider>
    </ToastProvider>
  </ThemeProvider>,
);
