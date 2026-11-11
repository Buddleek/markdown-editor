/** 编辑器视图拥有的附件 URL：合并并发读取，并阻止卸载后的异步任务泄漏 URL。 */
export class AssetUrlCache {
  private readonly urls = new Map<string, string>();
  private readonly pending = new Map<string, Promise<string | null>>();
  private disposed = false;

  constructor(private readonly read: (path: string) => Promise<Uint8Array>) {}

  resolve(path: string): Promise<string | null> {
    if (this.disposed) return Promise.resolve(null);
    const cached = this.urls.get(path);
    if (cached) return Promise.resolve(cached);
    const pending = this.pending.get(path);
    if (pending) return pending;
    const result = this.read(path).then((bytes) => {
      if (this.disposed) return null;
      const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)]));
      this.urls.set(path, url);
      return url;
    }).catch(() => null).finally(() => this.pending.delete(path));
    this.pending.set(path, result);
    return result;
  }

  dispose(): void {
    this.disposed = true;
    for (const url of this.urls.values()) URL.revokeObjectURL(url);
    this.urls.clear();
    this.pending.clear();
  }
}
