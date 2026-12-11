import { env } from './env.js';

type Row = any;
const usePg = !!(env.databaseUrl && (env.databaseUrl.startsWith('postgres://') || env.databaseUrl.startsWith('postgresql://')));

let sqliteDb: any = null;
let pgPool: any = null;
let pgClient: any = null; // transaction client

function toPg(sql: string) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

function getPg() { return pgClient || pgPool; }

export async function initDb() {
  if (usePg) {
    const pg: any = await import('pg');
    const Pool = pg.Pool || pg.default?.Pool;
    pgPool = new Pool({
      connectionString: env.databaseUrl,
      ssl: env.databaseSsl ? { rejectUnauthorized: false } : undefined,
    });
    await pgPool.query('SELECT 1');
    console.log('[DB] PostgreSQL conectado');
  } else {
    const mod: any = await import('better-sqlite3');
    const Database = mod.default || mod;
    sqliteDb = new Database(env.databasePath);
    try { sqliteDb.pragma('journal_mode = WAL'); } catch {}
    console.log('[DB] SQLite em', env.databasePath);
  }
}

export function dbKind() { return usePg ? 'postgres' : 'sqlite'; }

export async function dbExec(sql: string): Promise<void> {
  if (usePg) {
    // pg doesn't support multiple statements in one query in all cases; split safely by ;
    const statements = sql.split(/;\s*\n/).map(s => s.trim()).filter(Boolean);
    for (const st of statements) {
      await getPg().query(st);
    }
  } else {
    sqliteDb.exec(sql);
  }
}

export async function dbGet<T = Row>(sql: string, params: any[] = []): Promise<T | undefined> {
  if (usePg) {
    const r = await getPg().query(toPg(sql), params);
    return r.rows[0] as T | undefined;
  }
  return sqliteDb.prepare(sql).get(...params) as T | undefined;
}

export async function dbAll<T = Row>(sql: string, params: any[] = []): Promise<T[]> {
  if (usePg) {
    const r = await getPg().query(toPg(sql), params);
    return (r.rows || []) as T[];
  }
  return sqliteDb.prepare(sql).all(...params) as T[];
}

export async function dbRun(sql: string, params: any[] = []): Promise<{ lastInsertRowid?: any; changes?: number }> {
  if (usePg) {
    let q = sql;
    const isInsert = /^\s*insert\s+/i.test(sql) && !/returning\s+/i.test(sql);
    if (isInsert) q = sql + ' RETURNING id';
    const r = await getPg().query(toPg(q), params);
    const id = r.rows?.[0]?.id;
    return { lastInsertRowid: id, changes: r.rowCount ?? 0 };
  }
  const info = sqliteDb.prepare(sql).run(...params);
  return { lastInsertRowid: (info as any).lastInsertRowid, changes: (info as any).changes };
}

export async function dbTransaction<T>(fn: () => Promise<T>): Promise<T> {
  if (usePg) {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      pgClient = client;
      const result = await fn();
      await client.query('COMMIT');
      return result;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch {}
      throw e;
    } finally {
      pgClient = null;
      try { client.release(); } catch {}
    }
  }
  sqliteDb.exec('BEGIN');
  try {
    const result = await fn();
    sqliteDb.exec('COMMIT');
    return result;
  } catch (e) {
    try { sqliteDb.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

export function isPostgres() { return usePg; }
