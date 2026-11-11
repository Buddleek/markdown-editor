import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { SyncReport } from '@md/sync-core';
import { useToast } from '@md/ui';
import { useWorkspace } from '../state/workspace.js';
import { loadSyncSettings, markSyncCompleted, subscribeSyncSettings, watchSyncConnection } from './settings.js';
import { runSync } from './sync-adapter.js';

export interface AutoSyncCallbacks {
  /** 后台同步产生需要人工处理的冲突时回调（App 打开冲突差异视图） */
  onConflicts: (conflicts: SyncReport['conflicts']) => void;
}

/**
 * 自动后台同步（M4 余项）：按设置间隔周期执行，与手动同步共用互斥锁。
 * - 每轮先把全部打开文档冲刷落盘（最新内容先参与同步）；
 * - 同步后协调打开的会话（拉取内容跟随到编辑器）；
 * - 无变更或成功时安静；冲突/错误以提示呈现，不打断写作；
 * - 失败（网络等）仅控制台记录，下一轮自动重试。
 */
export function useAutoSync(callbacks: AutoSyncCallbacks): void {
  const w = useWorkspace();
  const toast = useToast();
  const sync = useSyncExternalStore(subscribeSyncSettings, loadSyncSettings);
  // 用 ref 持有最新上下文：interval 不随编辑状态重建，定时节奏稳定
  const latest = useRef({ w, toast, callbacks });
  latest.current = { w, toast, callbacks };

  const enabled = sync?.autoSync === true;
  const intervalMin = sync?.autoSyncIntervalMin ?? 5;
  const connected = sync !== null;

  useEffect(() => {
    if (!connected || !enabled) return;
    const timer = window.setInterval(() => {
      void (async () => {
        const current = loadSyncSettings();
        if (!current?.autoSync) return;
        const { w: cw, toast: t } = latest.current;
        const connection = watchSyncConnection(current);
        try {
          const flushed = await cw.flushAllOpen();
          connection.throwIfAborted();
          if (!flushed) {
            t.show('后台同步前有文档保存失败，本轮跳过', { kind: 'error' });
            return;
          }
          const report = await runSync(cw.ws, current, connection, async () => {
            const workspace = latest.current.w;
            if (workspace.ws !== cw.ws) return;
            await workspace.reconcileOpenDocs();
            await workspace.refreshFiles();
          });
          connection.throwIfAborted();
          if (!report) return; // 手动同步进行中：本轮让位
          if (!markSyncCompleted(current)) return;
          if (report.conflicts.length > 0 || report.errors.length > 0) {
            const parts = [`推送 ${report.pushed}`, `拉取 ${report.pulled}`];
            if (report.conflicts.length) parts.push(`${report.conflicts.length} 个冲突需处理`);
            if (report.errors.length) parts.push(`${report.errors.length} 项待处理`);
            t.show(`后台同步完成：${parts.join('，')}`, { kind: 'info', durationMs: 8000 });
            if (report.conflicts.length) latest.current.callbacks.onConflicts(report.conflicts);
          }
        } catch (err) {
          if (!connection.signal.aborted) console.warn('[auto-sync] 后台同步失败（下轮自动重试）：', err);
        } finally {
          connection.dispose();
        }
      })();
    }, Math.max(1, intervalMin) * 60_000);
    return () => window.clearInterval(timer);
  }, [connected, enabled, intervalMin]);
}
