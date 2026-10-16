import type { PersistedStateJson, SyncStateBackend } from './backends.js';

/**
 * PostgreSQL 状态后端（P3，计划书 6.1）：整份服务器状态存单行 JSONB。
 * 与文件实现的「全量快照」语义一一对应——save() 收到的就是完整状态，
 * 单条 UPSERT 天然原子；按表归一化反而要把 SyncStore 的内部结构拆到
 * 多表并自造事务边界，换不来任何新能力。
 */

/** 驱动最小接口：生产用 node-pg Pool，测试用内嵌 Postgres 引擎（PGlite），
 *  两者都天然满足 { rows } 形态，SQL 在真实 Postgres 上验证。 */
export interface SqlQueryer {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
}

export class PgStateBackend implements SyncStateBackend {
  constructor(
    private readonly db: SqlQueryer,
    table = 'sync_state',
  ) {
    // 表名来自环境变量并直接拼入 SQL：仅放行安全标识符，拼坏 SQL 或
    // 夹带子句都在这里拒绝（连接串之外的唯一可注入面）
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(table)) {
      throw new Error(`表名含非法字符（仅允许字母/数字/下划线，≤63 字符）：${table}`);
    }
    this.table = table;
  }

  private readonly table: string;

  async ensure(): Promise<void> {
    // 表名来自配置常量而非用户输入，插值安全
    await this.db.query(
      `CREATE TABLE IF NOT EXISTS ${this.table} (
         id integer PRIMARY KEY,
         state jsonb NOT NULL,
         updated_at timestamptz NOT NULL DEFAULT now(),
         CONSTRAINT ${this.table}_single_row CHECK (id = 1)
       )`,
    );
  }

  async load(): Promise<PersistedStateJson | null> {
    const { rows } = await this.db.query<{ state: unknown }>(
      `SELECT state FROM ${this.table} WHERE id = 1`,
    );
    if (rows.length === 0) return null;
    // jsonb 由 PG 校验，不存在文件实现里的「损坏隔离」路径；驱动可能返回
    // 对象或字符串（序列化格式随驱动版本），两者都接受
    const raw = rows[0]!.state;
    return (typeof raw === 'string' ? JSON.parse(raw) : raw) as PersistedStateJson;
  }

  async save(state: PersistedStateJson): Promise<void> {
    await this.db.query(
      `INSERT INTO ${this.table} (id, state) VALUES (1, $1::jsonb)
       ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
      [JSON.stringify(state)],
    );
  }
}

/** 生产装配：懒加载 node-pg——未配置 SYNC_DB_URL 时零驱动开销。 */
export async function createPgQueryer(
  connectionString: string,
): Promise<SqlQueryer & { end(): Promise<void> }> {
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString });
  return {
    query: async <T = Record<string, unknown>>(text: string, values?: unknown[]) => {
      const result = await pool.query(text, values as unknown[]);
      return { rows: result.rows as T[] };
    },
    end: () => pool.end(),
  };
}
