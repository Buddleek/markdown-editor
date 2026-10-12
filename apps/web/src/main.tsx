import { createRoot } from 'react-dom/client';
import './styles.css';
import { ThemeProvider, ToastProvider } from '@md/ui';
import { WorkspaceProvider } from './state/workspace.js';
import { App } from './App.js';

const container = document.getElementById('root');
if (!container) throw new Error('找不到 #root 挂载点');

createRoot(container).render(
  <ThemeProvider>
    <ToastProvider>
      <WorkspaceProvider>
        <App />
      </WorkspaceProvider>
    </ToastProvider>
  </ThemeProvider>,
);
