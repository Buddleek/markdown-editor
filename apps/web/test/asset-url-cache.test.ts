import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssetUrlCache } from '../src/lib/asset-url-cache.js';

afterEach(() => vi.restoreAllMocks());

describe('editor asset URL lifecycle', () => {
  it('shares concurrent reads and revokes each created URL on disposal', async () => {
    const read = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:asset');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const cache = new AssetUrlCache(read);
    expect(await Promise.all([cache.resolve('a.png'), cache.resolve('a.png')])).toEqual(['blob:asset', 'blob:asset']);
    expect(await cache.resolve('a.png')).toBe('blob:asset');
    expect(read).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    cache.dispose();
    cache.dispose();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:asset');
    expect(await cache.resolve('a.png')).toBeNull();
  });

  it('does not create a URL when a pending read finishes after the view is destroyed', async () => {
    let finish!: (bytes: Uint8Array) => void;
    const read = vi.fn(() => new Promise<Uint8Array>((resolve) => { finish = resolve; }));
    const create = vi.spyOn(URL, 'createObjectURL');
    const cache = new AssetUrlCache(read);
    const pending = cache.resolve('slow.png');
    cache.dispose();
    finish(new Uint8Array([1]));
    expect(await pending).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('allows a missing asset to be retried', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('missing')).mockResolvedValue(new Uint8Array([1]));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:retry');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const cache = new AssetUrlCache(read);
    expect(await cache.resolve('later.png')).toBeNull();
    expect(await cache.resolve('later.png')).toBe('blob:retry');
    cache.dispose();
  });
});
