import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from 'react';

/** 无障碍基线：原生 button、可见焦点由 CSS :focus-visible 提供、aria-label 必填于图标按钮。 */
export function Button({
  variant = 'ghost',
  className = '',
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'danger' }) {
  return (
    <button type="button" className={`btn btn-${variant} ${className}`} {...rest}>
      {children}
    </button>
  );
}

/** 模态栈：Esc 只关闭最上层对话框（历史面板内嵌确认框时两层不同时关闭）。 */
const modalStack: symbol[] = [];

/** 模态对话框：Esc 关闭 + 点击遮罩关闭 + 基础焦点管理。 */
export function Modal({
  title,
  onClose,
  children,
  width = 480,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  width?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const idRef = useRef(Symbol('modal'));

  useEffect(() => {
    const myId = idRef.current;
    modalStack.push(myId);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (modalStack[modalStack.length - 1] !== myId) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKey);
    ref.current?.querySelector<HTMLElement>('input, textarea, button')?.focus();
    return () => {
      document.removeEventListener('keydown', onKey);
      const i = modalStack.indexOf(myId);
      if (i !== -1) modalStack.splice(i, 1);
    };
  }, [onClose]);

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} style={{ width }} ref={ref}>
        <header className="modal-head">
          <h2>{title}</h2>
          <Button aria-label="关闭对话框" onClick={onClose}>
            ✕
          </Button>
        </header>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

/** 确认对话框：异步操作期间禁用按钮防重复提交；失败时提示并保持打开可重试。 */
export function ConfirmDialog({
  title,
  message,
  confirmText = '确定',
  danger,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: ReactNode;
  confirmText?: string;
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const run = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onConfirm();
    } catch (err) {
      toast.show(err instanceof Error ? err.message : String(err), { kind: 'error' });
      setBusy(false);
      return; // 失败保持对话框打开：可重试或取消，不吞掉操作结果
    }
    setBusy(false);
  };

  return (
    <Modal
      title={title}
      onClose={() => {
        if (!busy) onCancel();
      }}
      width={420}
    >
      <p className="confirm-message">{message}</p>
      <div className="modal-actions">
        <Button
          onClick={() => {
            if (!busy) onCancel();
          }}
        >
          取消
        </Button>
        <Button variant={danger ? 'danger' : 'primary'} disabled={busy} onClick={() => void run()}>
          {busy ? '处理中…' : confirmText}
        </Button>
      </div>
    </Modal>
  );
}

// ---------- Toast ----------

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  kind: 'info' | 'error' | 'success';
  message: string;
  actions?: ToastAction[];
}

interface ToastContextValue {
  show: (message: string, opts?: { kind?: Toast['kind']; actions?: ToastAction[]; durationMs?: number }) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

/** 错误提示分型（计划书第 8 章）：拒绝权限、磁盘满、配额不足各有专门文案，不用泛化“失败”。 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);

  const show = useCallback<ToastContextValue['show']>((message, opts = {}) => {
    const id = nextId.current++;
    const durationMs = opts.durationMs ?? (opts.kind === 'error' ? 8000 : 3600);
    setToasts((prev) => [...prev.slice(-4), { id, kind: opts.kind ?? 'info', message, actions: opts.actions }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), durationMs);
  }, []);

  return (
    <ToastContext.Provider value={{ show }}>
      {children}
      <div className="toast-area" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`}>
            <span>{t.message}</span>
            {t.actions?.map((a) => (
              <button
                key={a.label}
                type="button"
                className="toast-action"
                onClick={() => {
                  a.run();
                  setToasts((prev) => prev.filter((x) => x.id !== t.id));
                }}
              >
                {a.label}
              </button>
            ))}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast 必须在 ToastProvider 内使用');
  return ctx;
}
