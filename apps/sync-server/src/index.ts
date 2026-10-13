import { buildServer } from './app.js';

/** 同步服务入口：PORT（默认 8787）、SYNC_DATA_DIR（默认 ./data）。 */
const port = Number.parseInt(process.env.PORT ?? '8787', 10);
const host = process.env.HOST ?? '127.0.0.1';

const app = await buildServer({ logger: true });
await app.listen({ port, host });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}
