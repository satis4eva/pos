import pg from 'pg';
import { build } from '../server/app.js';
import { migrate } from '../server/db.js';
export const url = process.env.TEST_DATABASE_URL || 'postgres://pos:pos@localhost:5432/pos_test';

/** A fresh, empty schema and a running app. Only ever point TEST_DATABASE_URL at a throwaway database. */
export async function fresh(opts = {}) {
  if (!/test/.test(new URL(url).pathname)) throw new Error('The test database name must contain "test": its contents are deleted.');
  const c = new pg.Client({ connectionString: url }); await c.connect();
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public'); await c.end();
  const log = console.log; console.log = () => {}; await migrate(url); console.log = log;
  return build({ url, ...opts });
}
/** A signed-in browser stand-in that keeps its cookie. */
export function client(app) {
  let cookie = '';
  const call = async (method, path, payload, headers = {}) => {
    const r = await app.inject({ method, url: '/api/' + path, headers: { 'x-pos': '1', cookie, ...headers }, ...(payload ? { payload } : {}) });
    const c = r.headers['set-cookie']; if (c) cookie = String(c).split(';')[0];
    return { status: r.statusCode, body: r.body ? r.json() : null };
  };
  const ok = async (...a) => { const r = await call(...a); if (r.status !== 200) throw new Error(`${a[0]} ${a[1]}: ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  return { call, ok };
}
let n = 0;
export async function business(app, name = 'Shop') {
  const c = client(app), email = `owner${++n}@example.com`;
  // each sign-up comes from its own address so the limiter does not get in the way
  const r = await app.inject({ method: 'POST', url: '/api/signup', headers: { 'x-pos': '1' }, remoteAddress: '10.0.0.' + n, payload: { business: name, name: 'Olu', email, password: 'correct horse' } });
  if (r.statusCode !== 200) throw new Error(r.body);
  await c.ok('POST', 'login', { email, password: 'correct horse' });
  return { ...c, email };
}
