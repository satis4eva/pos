import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

export function connect(url) {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  pool.on('error', e => console.error('database connection lost:', e.message));

  /** Run fn in one transaction, seeing only this business's rows. */
  async function tenant(business, fn) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.business', $1, true)", [business]);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { c.release(); }
  }
  return { pool, tenant, close: () => pool.end() };
}

export async function migrate(url) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query('SELECT pg_advisory_lock(727001)');
    await c.query('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, at timestamptz DEFAULT now())');
    const { rows: [who] } = await c.query('SELECT rolsuper OR rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user');
    if (who.bypass) throw new Error('This database user bypasses row-level security, so businesses would not be kept apart. Use a normal user (see README).');
    const dir = new URL('../migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter(f => f.endsWith('.sql')).sort()) {
      if ((await c.query('SELECT 1 FROM migrations WHERE name=$1', [f])).rowCount) continue;
      await c.query('BEGIN');
      try { await c.query(await readFile(new URL(f, dir), 'utf8')); await c.query('INSERT INTO migrations(name) VALUES($1)', [f]); await c.query('COMMIT'); }
      catch (e) { await c.query('ROLLBACK'); throw e; }
      console.log('applied', f);
    }
  } finally { await c.end(); }
}
