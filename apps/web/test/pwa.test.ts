import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => { vi.resetModules(); vi.stubEnv('PROD', true); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

function environment() {
  const worker = Object.assign(new EventTarget(), { state: 'installed', postMessage: vi.fn() });
  const reg = Object.assign(new EventTarget(), { waiting: worker, installing: null as typeof worker | null });
  const sw = Object.assign(new EventTarget(), { controller: {}, register: vi.fn().mockResolvedValue(reg) });
  const windowMock = Object.assign(new EventTarget(), { location: { reload: vi.fn() } });
  vi.stubGlobal('navigator', { serviceWorker: sw });
  vi.stubGlobal('window', windowMock);
  vi.stubGlobal('document', { readyState: 'complete' });
  return { worker, reg, sw, windowMock };
}

describe('PWA 更新订阅与接管', () => {
  it('注册时已经 waiting 的更新也会提示，确认后等待接管再刷新', async () => {
    const { worker, sw, windowMock } = environment();
    const { registerServiceWorker, applyUpdateAndReload } = await import('../src/lib/pwa.js');
    const ready = vi.fn();
    const cleanup = registerServiceWorker(ready);
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    applyUpdateAndReload();
    expect(worker.postMessage).toHaveBeenCalledWith('SKIP_WAITING');
    expect(windowMock.location.reload).not.toHaveBeenCalled();
    sw.dispatchEvent(new Event('controllerchange'));
    expect(windowMock.location.reload).toHaveBeenCalledOnce();
    cleanup();
  });

  it('卸载后清理更新及安装状态监听器', async () => {
    const { reg, worker } = environment();
    reg.waiting = null as unknown as typeof worker;
    reg.installing = worker;
    worker.state = 'installing';
    const { registerServiceWorker } = await import('../src/lib/pwa.js');
    const ready = vi.fn();
    const cleanup = registerServiceWorker(ready);
    await Promise.resolve();
    cleanup();
    worker.state = 'installed';
    worker.dispatchEvent(new Event('statechange'));
    reg.dispatchEvent(new Event('updatefound'));
    expect(ready).not.toHaveBeenCalled();
  });

  it('注册尚未完成即卸载时不再产生更新提示', async () => {
    const { reg, sw } = environment();
    const pending = Promise.withResolvers<typeof reg>();
    sw.register.mockReturnValue(pending.promise);
    const { registerServiceWorker } = await import('../src/lib/pwa.js');
    const ready = vi.fn();
    registerServiceWorker(ready)();
    pending.resolve(reg);
    await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();
  });
});
