/** 同源窗口使用 Web Locks；无此能力时仍串行化同一进程内的多个存储实例。 */
const pending = new Map<string, Promise<void>>();

export async function withStorageLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const name = `md-editor-storage:${key}`;
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(name, work);
  }
  const previous = pending.get(name) ?? Promise.resolve();
  const run = previous.then(work);
  const tail = run.then(() => undefined, () => undefined);
  pending.set(name, tail);
  try {
    return await run;
  } finally {
    if (pending.get(name) === tail) pending.delete(name);
  }
}
