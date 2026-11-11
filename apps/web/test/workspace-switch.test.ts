import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  pick: vi.fn(), save: vi.fn(), load: vi.fn(), permission: vi.fn(), reload: vi.fn(),
}));
vi.mock('@md/storage-browser', () => ({
  IndexedDbStorage: class {}, createBrowserWorkspace: vi.fn(), clearDirectoryHandle: vi.fn(),
  createFileSystemAccessWorkspace: vi.fn(), supportsFileSystemAccess: () => true,
  pickLocalDirectory: mocks.pick, saveDirectoryHandle: mocks.save,
  loadDirectoryHandle: mocks.load, requestLocalDirectoryPermission: mocks.permission,
}));
import { openLocalDirectory, reconnectLocalDirectory } from '../src/bootstrap.js';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('window', { location: { reload: mocks.reload } });
  mocks.pick.mockResolvedValue({ name: 'notes' });
  mocks.load.mockResolvedValue({ name: 'notes' });
  mocks.permission.mockResolvedValue(true);
});
afterEach(() => vi.unstubAllGlobals());

describe('切换目录前保存当前文稿', () => {
  it('保存失败不持久化新目录、不刷新', async () => {
    expect(await openLocalDirectory(async () => false)).toBe('blocked');
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.reload).not.toHaveBeenCalled();
  });
  it('先请求目录授权，等待保存成功后再切换', async () => {
    const gate = Promise.withResolvers<boolean>();
    const flush = vi.fn(() => gate.promise);
    const switching = openLocalDirectory(flush);
    await vi.waitFor(() => expect(flush).toHaveBeenCalled());
    expect(mocks.pick).toHaveBeenCalled();
    expect(mocks.reload).not.toHaveBeenCalled();
    gate.resolve(true);
    expect(await switching).toBe('opened');
    expect(mocks.save).toHaveBeenCalledWith({ name: 'notes' });
    expect(mocks.reload).toHaveBeenCalledOnce();
  });
  it('重新授权后保存失败也不能刷新丢稿', async () => {
    expect(await reconnectLocalDirectory('notes', async () => false)).toBe('blocked');
    expect(mocks.reload).not.toHaveBeenCalled();
  });
  it('权限拒绝时不尝试刷新或切换', async () => {
    mocks.permission.mockResolvedValue(false);
    const flush = vi.fn();
    expect(await reconnectLocalDirectory('notes', flush)).toBe('denied');
    expect(flush).not.toHaveBeenCalled();
    expect(mocks.reload).not.toHaveBeenCalled();
  });
});
