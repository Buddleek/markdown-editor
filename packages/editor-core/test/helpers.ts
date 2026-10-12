/** 测试辅助：可手动决议的 Promise 与微任务节拍。 */
export class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (reason: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }

  /** 推进微任务队列，让已 resolve 的 Promise 链走完。 */
  static async tick(times = 6): Promise<void> {
    for (let i = 0; i < times; i++) await Promise.resolve();
  }
}
