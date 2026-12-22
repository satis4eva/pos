import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import fstatic from '@fastify/static';
import pg from 'pg';
import { connect } from './db.js';
import { randomBytes } from 'node:crypto';
import { COOKIE, RANK, cookie, digest, hash, limiter, memberFor, startSession, tokenFrom, verify } from './auth.js';
import { INDUSTRIES } from '../shared/industries.js';
import { fitOf } from '../shared/fit.js';
import { receiptNo, refundNet, totals, vatOf, vatRate } from '../shared/money.js';

const fail = (code, message) => Object.assign(new Error(message), { statusCode: code, expose: true });
const path = p => fileURLToPath(new URL('../' + p, import.meta.url));

/* request shapes. Unknown fields are dropped, wrong types are refused. */
const str = (max, min = 0) => ({ type: 'string', maxLength: max, minLength: min });
const int = (min, max = 2e9) => ({ type: 'integer', minimum: min, maximum: max });
const id = { type: 'string', pattern: '^[\\w-]{1,80}$' }, bool = { type: 'boolean' };
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const arr = (items, maxItems, minItems = 0) => ({ type: 'array', items, maxItems, minItems });
const map = v => ({ type: 'object', additionalProperties: v, maxProperties: 200 });
const nullable = s => ({ anyOf: [s, { type: 'null' }] });
const disc = nullable(obj({ t: { enum: ['%', '£'] }, v: { type: 'number', exclusiveMinimum: 0, maximum: 1e9 } }, ['t', 'v']));
const saleLine = obj({ pid: str(80), name: str(80, 1), price: int(0), vat: { enum: [0, 5, 20] }, eat: bool, qty: int(1, 9999) }, ['name', 'price', 'vat', 'qty']);
const product = obj({ name: str(80, 1), price: int(0), cost: nullable(int(0)), vat: { enum: [0, 5, 20] }, eat: bool, cat: str(40), code: str(60), sup: str(60), track: bool, min: nullable(int(0)), rq: nullable(int(1)), x: map(str(80)), sp: map(int(0)), stock: map(int(-1e6, 1e6)) }, ['name', 'price', 'vat']);
const pin = str(8, 4), email = { ...str(200, 3), pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' };

export async function build({ url, secure = false, trustProxy = false, signupCode = '', send = null, publicUrl = '', logger = false }) {
  const db = connect(url), bus = new EventEmitter().setMaxListeners(0);
  const app = Fastify({ logger, trustProxy, bodyLimit: 4 * 1024 * 1024, ajv: { customOptions: { coerceTypes: false, removeAdditional: true } } });

  /* live updates: any server process tells every other through the database */
  const ear = new pg.Client({ connectionString: url });
  ear.on('notification', n => { const [b, topic] = n.payload.split(':'); bus.emit(b, topic); });
  ear.on('error', e => { console.error('live update connection lost, restarting:', e.message); process.exitCode = 1; app.close().finally(() => process.exit(1)); });
  await ear.connect(); await ear.query('LISTEN pos');
  const tell = (c, b, ...topics) => Promise.all(topics.map(t => c.query("SELECT pg_notify('pos',$1)", [b + ':' + t])));
  app.addHook('onClose', async () => { ear.removeAllListeners('error'); ear.on('error', () => {}); await ear.end(); await db.close(); });
  app.addHook('preClose', async () => bus.emit('bye'));

  app.addHook('onRequest', async (req, rep) => {
    rep.headers({
      'content-security-policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'permissions-policy': 'camera=(self), microphone=(), geolocation=()', 'referrer-policy': 'same-origin', 'x-content-type-options': 'nosniff',
      ...(secure ? { 'strict-transport-security': 'max-age=31536000' } : {}), ...(req.url.startsWith('/api/') ? { 'cache-control': 'no-store' } : {}),
    });
    // other sites cannot send this header, so they cannot act as a signed-in member
    if (req.url.startsWith('/api/') && !['GET', 'HEAD'].includes(req.method) && req.headers['x-pos'] !== '1') throw fail(403, 'Request refused.');
  });
  app.setErrorHandler((e, req, rep) => {
    if (e.validation) return rep.code(400).send({ error: 'Check the details and try again.', detail: e.message });
    if (e.code === '23505' && e.constraint === 'products_code') return rep.code(409).send({ error: 'Another item already uses that barcode.' });
    if (e.code === '23505' && e.constraint === 'members_email') return rep.code(409).send({ error: 'That email address already has an account.' });
    if (e.code === '23505' && e.constraint === 'held_spot') return rep.code(409).send({ error: 'That one already has an order.' });
    if (e.code === '23503') return rep.code(400).send({ error: 'That store or item no longer exists.' });
    if (e.expose || (e.statusCode >= 400 && e.statusCode < 500)) return rep.code(e.statusCode).send({ error: e.message });
    console.error(req.method, req.routeOptions?.url, e); rep.code(500).send({ error: 'Something went wrong. Try again.' });
  });

  /** A route for signed-in members of at least this role. fn runs in one transaction limited to their business. */
  const route = (method, url, role, body, fn) => app.route({
    method, url, schema: body ? { body } : {},
    preHandler: async req => {
      req.me = await memberFor(db.pool, tokenFrom(req));
      if (!req.me) throw fail(401, 'Sign in to continue.');
      if (RANK[req.me.role] < RANK[role]) throw fail(403, `Only ${role === 'owner' ? 'an owner' : 'a manager or owner'} can do that.`);
    },
    handler: (req, rep) => db.tenant(req.me.business_id, c => fn(c, req, rep)).then(x => x ?? { ok: true }),
  });
  const settingsOf = async (c, b) => (await c.query('SELECT settings FROM businesses WHERE id=$1', [b])).rows[0].settings;

  /* ---------- accounts ---------- */
  const tries = limiter(10, 10 * 60e3), signups = limiter(5, 60 * 60e3);
  app.post('/api/signup', { schema: { body: obj({ business: str(60, 1), name: str(60, 1), email, password: str(200, 10), code: str(100) }, ['business', 'name', 'email', 'password']) } }, async (req, rep) => {
    if (!signups(req.ip)) throw fail(429, 'Too many new accounts from here. Try again in an hour.');
    if (signupCode && req.body.code?.trim() !== signupCode) throw fail(403, 'That invitation code is not right.');
    const b = req.body, pw = await hash(b.password), c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      const { rows: [biz] } = await c.query('INSERT INTO businesses(settings) VALUES($1) RETURNING id', [{ name: b.business.trim() }]);
      await c.query("SELECT set_config('app.business',$1,true)", [biz.id]);
      const { rows: [m] } = await c.query("INSERT INTO members(business_id,name,email,password_hash,role) VALUES($1,$2,$3,$4,'owner') RETURNING *", [biz.id, b.name.trim(), b.email.trim(), pw]);
      await c.query("INSERT INTO stores(id,name) VALUES('main','Main store')");
      const token = await startSession(c, m);
      await c.query('COMMIT'); rep.header('set-cookie', cookie(token, secure)); return { ok: true };
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  });
  app.get('/api/config', async () => ({ inviteOnly: !!signupCode, emails: !!send }));
  app.post('/api/login', { schema: { body: obj({ email: str(200), password: str(200) }, ['email', 'password']) } }, async (req, rep) => {
    const key = req.body.email.trim().toLowerCase();
    if (!tries('ip' + req.ip + key) || !tries('em' + key)) throw fail(429, 'Too many attempts. Try again in 10 minutes.');
    const { rows: [m] } = await db.pool.query('SELECT * FROM members WHERE lower(email)=$1 AND active', [key]);
    if (!await verify(req.body.password, m?.password_hash)) throw fail(401, 'That email address and password do not match.');
    await db.pool.query('DELETE FROM sessions WHERE expires_at<now()');
    rep.header('set-cookie', cookie(await startSession(db.pool, m), secure)); return { ok: true };
  });

  /* A forgotten password: a link that works once, for an hour, sent to the address on the account. The reply is the
     same, and as quick, whether or not the address has an account. */
  const asks = limiter(20, 60 * 60e3), mails = limiter(3, 60 * 60e3), uses = limiter(20, 60 * 60e3);
  const mailTo = (to, subject, text) => send({ to, subject, text }).catch(e => console.error('email not sent:', e.message));
  const sendLink = async address => {
    const { rows: [m] } = await db.pool.query('SELECT id,email FROM members WHERE lower(email)=$1 AND active AND password_hash IS NOT NULL', [address]);
    if (!m) return;
    const token = randomBytes(32).toString('base64url');
    await db.pool.query("INSERT INTO resets(member_id,token_hash,email,expires_at) VALUES($1,$2,$3,now()+interval '1 hour') ON CONFLICT(member_id) DO UPDATE SET token_hash=$2,email=$3,expires_at=now()+interval '1 hour'", [m.id, digest(token), m.email]);
    // the token goes after a #, which browsers never send to a server, so it stays out of web server logs
    await mailTo(m.email, 'Choose a new POS password', `Someone asked for a new password for the POS account that uses this email address.\n\nTo choose a new password, open this link within the next hour:\n${publicUrl}/#reset=${token}\n\nIf it was not you, ignore this email. Your password has not changed.\n`);
  };
  app.post('/api/forgot', { schema: { body: obj({ email }, ['email']) } }, async req => {
    if (!send) throw fail(404, 'Password emails are not set up yet. Ask whoever runs this POS to reset it for you.');
    if (!asks(req.ip)) throw fail(429, 'Too many tries. Try again in an hour.');
    const address = req.body.email.toLowerCase();
    if (mails(address)) sendLink(address).catch(e => console.error('password link not made:', e.message));
    return { ok: true };
  });
  app.post('/api/reset', { schema: { body: obj({ token: str(100, 1), password: str(200, 10) }, ['token', 'password']) } }, async (req, rep) => {
    if (!uses(req.ip)) throw fail(429, 'Too many tries. Try again in an hour.');
    const pw = await hash(req.body.password), c = await db.pool.connect(); let m;
    try {
      await c.query('BEGIN');
      ({ rows: [m] } = await c.query('WITH r AS (DELETE FROM resets WHERE token_hash=$1 RETURNING *) UPDATE members m SET password_hash=$2 FROM r WHERE m.id=r.member_id AND r.expires_at>now() AND m.email=r.email AND m.active RETURNING m.*', [digest(req.body.token), pw]));
      if (!m) throw fail(400, 'This link has expired or has already been used. Ask for a new one.');
      await c.query('DELETE FROM sessions WHERE member_id=$1', [m.id]); // signs out anyone who knew the old password
      rep.header('set-cookie', cookie(await startSession(c, m), secure));
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    if (send) mailTo(m.email, 'Your POS password was changed', 'The password for your POS account has just been changed, and every other device was signed out.\n\nIf it was not you, ask for a new password from the sign-in screen straight away.\n');
    return { ok: true };
  });
  app.post('/api/logout', async (req, rep) => { const t = tokenFrom(req); if (t) await db.pool.query('DELETE FROM sessions WHERE token_hash=$1', [t]); rep.header('set-cookie', cookie('', secure)); return { ok: true }; });

  // Another member takes over a till that is already signed in, with their PIN. Failures are counted outside the
  // request's transaction so that refusing the PIN does not undo the count.
  route('POST', '/api/switch', 'cashier', obj({ member: id, pin }, ['member', 'pin']), async (c, req, rep) => {
    const { rows: [m] } = await db.pool.query('UPDATE members SET pin_fails=pin_fails+1, locked_until=CASE WHEN pin_fails+1>=5 THEN now()+interval \'5 minutes\' ELSE locked_until END WHERE id=$1 AND business_id=$2 AND active AND pin_hash IS NOT NULL AND (locked_until IS NULL OR locked_until<now()) RETURNING *', [req.body.member, req.me.business_id]).catch(() => ({ rows: [] }));
    if (!m) throw fail(429, 'This PIN is not set, or is locked for 5 minutes after too many tries.');
    if (!await verify(req.body.pin, m.pin_hash)) throw fail(401, 'Wrong PIN.');
    await db.pool.query('UPDATE members SET pin_fails=0, locked_until=NULL WHERE id=$1', [m.id]);
    await c.query('DELETE FROM sessions WHERE token_hash=$1', [tokenFrom(req)]);
    rep.header('set-cookie', cookie(await startSession(c, m), secure));
  });

  const memberBody = obj({ name: str(60, 1), email: nullable(email), password: str(200, 10), pin, role: { enum: Object.keys(RANK) }, active: bool }, ['name', 'role']);
  const pinRule = b => { if (b.pin && !/^\d+$/.test(b.pin)) throw fail(400, 'A PIN is 4 to 8 digits.'); if (b.pin && b.role !== 'cashier' && b.pin.length < 6) throw fail(400, 'Managers and owners need a PIN of at least 6 digits.'); };
  route('GET', '/api/members', 'owner', null, async (c, req) => (await c.query('SELECT id,name,email,role,active,pin_hash IS NOT NULL AS "hasPin",password_hash IS NOT NULL AS "hasPassword" FROM members WHERE business_id=$1 ORDER BY created_at', [req.me.business_id])).rows);
  route('POST', '/api/members', 'owner', memberBody, async (c, req) => {
    const b = req.body; pinRule(b);
    if (!b.pin && !(b.email && b.password)) throw fail(400, 'Give them a PIN, or an email address and password.');
    await c.query('INSERT INTO members(business_id,name,email,password_hash,pin_hash,role) VALUES($1,$2,$3,$4,$5,$6)', [req.me.business_id, b.name.trim(), b.email || null, b.password ? await hash(b.password) : null, b.pin ? await hash(b.pin) : null, b.role]);
    await tell(c, req.me.business_id, 'state');
  });
  route('PUT', '/api/members/:id', 'owner', memberBody, async (c, req) => {
    const b = req.body, B = req.me.business_id, mid = req.params.id; if (!/^[0-9a-f-]{36}$/.test(mid)) throw fail(404, 'No such person.');
    await c.query('SELECT 1 FROM businesses WHERE id=$1 FOR UPDATE', [B]); // one change at a time, so the last owner cannot be lost
    const { rows: [old] } = await c.query('SELECT * FROM members WHERE id=$1 AND business_id=$2', [mid, B]);
    if (!old) throw fail(404, 'No such person.');
    pinRule(b); if (b.role !== 'cashier' && old.role === 'cashier' && old.pin_hash && !b.pin) throw fail(400, 'Set a new PIN of at least 6 digits for this role.');
    await c.query('UPDATE members SET name=$3,email=$4,role=$5,active=$6,password_hash=coalesce($7,password_hash),pin_hash=coalesce($8,pin_hash),pin_fails=0,locked_until=NULL WHERE id=$1 AND business_id=$2', [mid, B, b.name.trim(), b.email || null, b.role, b.active ?? true, b.password ? await hash(b.password) : null, b.pin ? await hash(b.pin) : null]);
    if (!(await c.query("SELECT 1 FROM members WHERE business_id=$1 AND role='owner' AND active AND email IS NOT NULL AND password_hash IS NOT NULL", [B])).rowCount) throw fail(400, 'Keep at least one active owner who can sign in with an email address.');
    if (b.active === false || b.password || b.pin) await c.query('DELETE FROM sessions WHERE member_id=$1 AND token_hash<>$2', [mid, tokenFrom(req)]);
    if (b.active === false || b.password) await c.query('DELETE FROM resets WHERE member_id=$1', [mid]);
    await tell(c, B, 'state');
  });

  /* ---------- what a till needs to run ---------- */
  route('GET', '/api/state', 'cashier', null, async (c, req) => {
    const B = req.me.business_id, boss = req.me.role !== 'cashier', q = async (s, p) => (await c.query(s, p)).rows;
    const products = await q('SELECT id,name,price,cost,vat,eat,cat,code,sup,track,min,rq,x,sp,sample FROM products WHERE NOT deleted ORDER BY cat,name');
    if (!boss) for (const p of products) { delete p.cost; delete p.sup; }
    const levels = {}; for (const r of await q('SELECT s.store_id,s.product_id,s.qty FROM stock s')) (levels[r.store_id] ??= {})[r.product_id] = r.qty;
    const doc = r => ({ ...r.data, id: r.id, store: r.store_id, ts: +r.at });
    return {
      me: { id: req.me.id, name: req.me.name, role: req.me.role }, business: B, shop: await settingsOf(c, B), products, levels,
      stores: await q("SELECT id,name,addr,closed FROM stores ORDER BY id<>'main',name"),
      members: await q('SELECT id,name,role,pin_hash IS NOT NULL AS "hasPin" FROM members WHERE business_id=$1 AND active ORDER BY name', [B]),
      held: (await q('SELECT * FROM held ORDER BY at')).map(doc),
      orders: boss ? (await q('SELECT * FROM orders ORDER BY at')).map(doc) : [],
      moves: boss ? (await q('SELECT m.*, p.name AS staff FROM moves m LEFT JOIN members p ON p.id=m.member_id ORDER BY m.at DESC LIMIT 200')).map(r => ({ ...doc(r), to: r.to_id, staff: r.staff })) : [],
    };
  });
  app.get('/api/events', async (req, rep) => {
    const token = tokenFrom(req), me = await memberFor(db.pool, token); if (!me) throw fail(401, 'Sign in to continue.');
    rep.hijack(); const r = rep.raw; r.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' }); r.write('retry: 3000\n\n');
    const on = t => r.write(`event: change\ndata: ${t}\n\n`), end = () => r.end();
    const beat = setInterval(async () => { if (!await memberFor(db.pool, token).catch(() => me)) return end(); r.write(': still here\n\n'); }, 25e3);
    bus.on(me.business_id, on); bus.once('bye', end);
    r.on('close', () => { clearInterval(beat); bus.off(me.business_id, on); bus.off('bye', end); });
  });

  /* ---------- selling ---------- */
  const addStock = async (c, store, d) => { for (const [p, n] of Object.entries(d).sort(([a], [b]) => a < b ? -1 : 1)) if (n) await c.query('INSERT INTO stock(store_id,product_id,qty) VALUES($1,$2,$3) ON CONFLICT(business_id,store_id,product_id) DO UPDATE SET qty=stock.qty+$3', [store, p, n]); };
  const setStock = async (c, store, s) => { for (const [p, n] of Object.entries(s).sort(([a], [b]) => a < b ? -1 : 1)) await c.query('INSERT INTO stock(store_id,product_id,qty) VALUES($1,$2,$3) ON CONFLICT(business_id,store_id,product_id) DO UPDATE SET qty=$3', [store, p, n]); };
  const known = async (c, ids) => new Map((await c.query('SELECT * FROM products WHERE id=ANY($1)', [[...new Set(ids.filter(Boolean))]])).rows.map(p => [p.id, p]));
  const when = ts => Math.min(ts ?? Date.now(), Date.now()); // a sale can arrive late, never from the future

  route('POST', '/api/sales', 'cashier', obj({ id, store: id, ts: int(0, 9e15), mode: { enum: ['', 'in', 'out'] }, staff: str(60), table: nullable(int(1, 999)), lines: arr(saleLine, 500, 1), disc, pays: arr(obj({ m: { enum: ['cash', 'card'] }, amt: int(0), given: int(0) }, ['m', 'amt']), 20) }, ['id', 'store', 'lines', 'pays']), async (c, req) => {
    const b = req.body, B = req.me.business_id;
    const seen = await c.query('SELECT data FROM sales WHERE id=$1', [b.id]); if (seen.rowCount) return seen.rows[0].data;
    const set = await settingsOf(c, B), fit = fitOf(set), P = await known(c, b.lines.map(l => l.pid)), t = totals(b.lines, b.disc);
    if (b.disc?.t === '%' && b.disc.v > 100 || b.disc?.t === '£' && !Number.isInteger(b.disc.v)) throw fail(400, 'That discount is not valid.');
    if (b.pays.reduce((a, p) => a + p.amt, 0) !== t.total) throw fail(400, 'The payments do not add up to the total.');
    if (b.pays.some(p => p.given != null && p.given < p.amt)) throw fail(400, 'Less cash was given than recorded.');
    const lines = b.lines.map((l, i) => {
      const p = P.get(l.pid), list = p ? p.sp[b.store] ?? p.price : null;
      return { pid: p ? p.id : '', name: p ? p.name : l.name, price: l.price, qty: l.qty, net: t.net[i], vat: vatRate(p || l, { reg: set.reg, eat: fit.eat, mode: b.mode }),
        ...(p?.cost != null ? { cost: p.cost } : {}), ...(p && list !== l.price ? { list } : {}) }; // list: the price on file when the till charged another
    });
    const ts = when(b.ts), last = b.pays.at(-1), doc = { id: b.id, no: receiptNo(b.ts ?? ts, b.id), ts, store: b.store, type: 'sale', lines, sub: t.sub, off: t.off, total: t.total, vat: vatOf(lines), pays: b.pays, change: last?.given ? last.given - last.amt : 0, staff: b.staff || req.me.name, by: req.me.name, table: b.table || null, spot: b.table ? fit.spot : '', mode: fit.eat ? b.mode : '' };
    const ins = await c.query("INSERT INTO sales(id,store_id,member_id,at,type,total,data) VALUES($1,$2,$3,to_timestamp($4/1000.0),'sale',$5,$6) ON CONFLICT DO NOTHING", [b.id, b.store, req.me.id, ts, t.total, doc]);
    if (!ins.rowCount) return (await c.query('SELECT data FROM sales WHERE id=$1', [b.id])).rows[0].data;
    const d = {}; for (const l of lines) if (l.pid && P.get(l.pid).track) d[l.pid] = (d[l.pid] || 0) - l.qty;
    await addStock(c, b.store, d); await tell(c, B, 'sales', 'state'); return doc;
  });

  const refunded = async (c, sid) => { const n = {}; for (const r of (await c.query('SELECT data FROM sales WHERE of_id=$1', [sid])).rows) for (const l of r.data.lines) n[l.i] = (n[l.i] || 0) + l.qty; return n; };
  route('POST', '/api/refunds', 'cashier', obj({ id, of: id, store: id, ts: int(0, 9e15), lines: arr(obj({ i: int(0, 500), qty: int(1, 9999) }, ['i', 'qty']), 500, 1), method: { enum: ['cash', 'card'] }, restock: bool }, ['id', 'of', 'store', 'lines', 'method']), async (c, req) => {
    const b = req.body, B = req.me.business_id;
    if (req.me.role === 'cashier' && !(await settingsOf(c, B)).cashierRefunds) throw fail(403, 'Ask a manager to make this refund.');
    const { rows: [s] } = await c.query("SELECT data FROM sales WHERE id=$1 AND type='sale' FOR UPDATE", [b.of]); if (!s) throw fail(404, 'That sale was not found.');
    const seen = await c.query('SELECT data FROM sales WHERE id=$1', [b.id]); if (seen.rowCount) return seen.rows[0].data;
    const before = await refunded(c, b.of), used = new Set();
    const lines = b.lines.map(({ i, qty }) => {
      const l = s.data.lines[i], n = before[i] || 0; if (!l || used.has(i) || n + qty > l.qty) throw fail(409, 'Those items have already been refunded.'); used.add(i);
      return { pid: l.pid, name: l.name, price: l.price, vat: l.vat, i, qty, net: -refundNet(l, n, qty) };
    });
    const total = lines.reduce((a, l) => a + l.net, 0), ts = when(b.ts), doc = { id: b.id, no: receiptNo(b.ts ?? ts, b.id), ts, store: b.store, type: 'refund', of: b.of, lines, sub: total, off: 0, total, vat: vatOf(lines), pays: [{ m: b.method, amt: total }], change: 0, restock: !!b.restock, staff: s.data.staff, by: req.me.name };
    await c.query("INSERT INTO sales(id,store_id,member_id,at,type,of_id,total,data) VALUES($1,$2,$3,to_timestamp($4/1000.0),'refund',$5,$6,$7)", [b.id, b.store, req.me.id, ts, b.of, total, doc]);
    if (b.restock) { const P = await known(c, lines.map(l => l.pid)), d = {}; for (const l of lines) if (P.get(l.pid)?.track) d[l.pid] = (d[l.pid] || 0) + l.qty; await addStock(c, b.store, d); }
    await tell(c, B, 'sales', 'state'); return doc;
  });

  const DAY = 864e5;
  route('GET', '/api/sales', 'cashier', null, async (c, req) => {
    const from = Number(req.query.from) || 0, to = Number(req.query.to) || Date.now() + DAY;
    if (req.me.role === 'cashier' && from < Date.now() - 2 * DAY) throw fail(403, 'Ask a manager to see older sales.');
    const { rows } = await c.query("SELECT s.data, (SELECT jsonb_agg(r.data->'lines') FROM sales r WHERE r.of_id=s.id) AS back FROM sales s WHERE at>=to_timestamp($1/1000.0) AND at<to_timestamp($2/1000.0) AND ($3='' OR store_id=$3) ORDER BY at DESC LIMIT 20001", [from, to, String(req.query.store || '')]);
    const more = rows.length > 20000; if (more) rows.pop();
    return { more, sales: rows.map(({ data, back }) => { const n = {}; for (const L of back || []) for (const l of L) n[l.i] = (n[l.i] || 0) + l.qty; if (req.me.role === 'cashier') for (const l of data.lines) delete l.cost; return { ...data, refunded: n }; }) };
  });

  route('PUT', '/api/held/:id', 'cashier', obj({ name: str(60, 1), store: id, table: nullable(int(1, 999)), lines: arr(saleLine, 500, 1), disc, mode: { enum: ['', 'in', 'out'] }, staff: str(60) }, ['name', 'store', 'lines']), async (c, req) => {
    const { store, table, ...data } = req.body; await c.query('INSERT INTO held(id,store_id,spot,data) VALUES($1,$2,$3,$4)', [req.params.id, store, table || null, { ...data, table: table || null }]); await tell(c, req.me.business_id, 'state');
  });
  // Taking an open order removes it, so two tills can never both hold the same one.
  route('DELETE', '/api/held/:id', 'cashier', null, async (c, req) => { const r = await c.query('DELETE FROM held WHERE id=$1 RETURNING *', [req.params.id]); if (!r.rowCount) throw fail(409, 'Someone else has just opened that order.'); await tell(c, req.me.business_id, 'state'); return { ...r.rows[0].data, id: r.rows[0].id, store: r.rows[0].store_id }; });

  const cashSince = async (c, store, from) => (await c.query("SELECT coalesce(sum((p->>'amt')::int),0)::int AS n FROM sales, jsonb_array_elements(data->'pays') p WHERE store_id=$1 AND at>=to_timestamp($2/1000.0) AND p->>'m'='cash'", [store, from])).rows[0].n;
  route('GET', '/api/cash', 'cashier', null, async (c, req) => ({ cash: await cashSince(c, String(req.query.store), Number(req.query.from) || 0) }));
  route('POST', '/api/cashups', 'cashier', obj({ id, store: id, from: int(0, 9e15), counted: int(0) }, ['id', 'store', 'from', 'counted']), async (c, req) => {
    const b = req.body, expected = ((await settingsOf(c, req.me.business_id)).float || 0) + await cashSince(c, b.store, b.from);
    await c.query('INSERT INTO cashups(id,store_id,member_id,expected,counted) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [b.id, b.store, req.me.id, expected, b.counted]); return { expected };
  });

  /* ---------- items and stock ---------- */
  const COLS = ['name', 'price', 'cost', 'vat', 'eat', 'cat', 'code', 'sup', 'track', 'min', 'rq', 'x', 'sp'], BLANK = { cost: null, eat: false, cat: '', code: '', sup: '', track: false, min: null, rq: null, x: {}, sp: {} };
  const saveProduct = async (c, pid, p, sample = false) => {
    const v = { ...BLANK, ...p };
    await c.query(`INSERT INTO products(id,sample,${COLS}) VALUES($1,$2,${COLS.map((_, i) => '$' + (i + 3))}) ON CONFLICT(business_id,id) DO UPDATE SET deleted=false,sample=$2,${COLS.map((k, i) => `${k}=$${i + 3}`)}`, [pid, sample, ...COLS.map(k => v[k])]);
    for (const [s, n] of Object.entries(p.stock || {})) await setStock(c, s, { [pid]: n });
  };
  route('PUT', '/api/products/:id', 'manager', product, async (c, req) => { if (!/^[\w-]{1,80}$/.test(req.params.id)) throw fail(400, 'That item id is not valid.'); await saveProduct(c, req.params.id, req.body); await tell(c, req.me.business_id, 'state'); });
  route('DELETE', '/api/products/:id', 'manager', null, async (c, req) => { await c.query('UPDATE products SET deleted=true WHERE id=$1', [req.params.id]); await tell(c, req.me.business_id, 'state'); });
  route('POST', '/api/products/restore/:id', 'manager', null, async (c, req) => { await c.query('UPDATE products SET deleted=false WHERE id=$1', [req.params.id]); await tell(c, req.me.business_id, 'state'); });
  route('DELETE', '/api/samples', 'manager', null, async (c, req) => { await c.query('UPDATE products SET deleted=true WHERE sample'); await tell(c, req.me.business_id, 'state'); });
  // An item whose barcode is already on file is updated: only the columns the list has are changed.
  route('POST', '/api/import', 'manager', obj({ store: id, items: arr({ ...product, properties: { ...product.properties, stock: nullable(int(-1e6, 1e6)) } }, 5000, 1) }, ['store', 'items']), async (c, req) => {
    const by = new Map((await c.query("SELECT * FROM products WHERE NOT deleted AND code<>''")).rows.map(p => [p.code, p])), run = Date.now().toString(36); let n = 0;
    for (const { stock, ...p } of req.body.items) { const old = p.code && by.get(p.code), pid = old ? old.id : `i${run}-${n}`, v = old ? { ...Object.fromEntries(COLS.map(k => [k, old[k]])), ...p, x: { ...old.x, ...p.x } } : p; await saveProduct(c, pid, { ...v, ...(stock != null ? { stock: { [req.body.store]: stock } } : {}) }); if (p.code) by.set(p.code, { ...BLANK, ...v, id: pid }); n++; }
    await tell(c, req.me.business_id, 'state'); return { n };
  });

  route('POST', '/api/moves', 'manager', obj({ id, kind: { enum: ['receive', 'count', 'adjust', 'transfer'] }, store: id, to: id, reason: str(40), ref: str(80), order: id, lines: arr(obj({ pid: id, qty: int(-1e6, 1e6), cost: nullable(int(0)) }, ['pid', 'qty']), 1000, 1) }, ['id', 'kind', 'store', 'lines']), async (c, req) => {
    const b = req.body, B = req.me.business_id; if ((await c.query('SELECT 1 FROM moves WHERE id=$1', [b.id])).rowCount) return;
    if (b.kind !== 'adjust' && b.lines.some(l => l.qty < 0) || new Set(b.lines.map(l => l.pid)).size !== b.lines.length) throw fail(400, 'Check the quantities.');
    if (b.kind === 'transfer' && (!b.to || b.to === b.store)) throw fail(400, 'Choose another store to send stock to.');
    const P = await known(c, b.lines.map(l => l.pid)); if (b.lines.some(l => !P.get(l.pid)?.track)) throw fail(400, 'One of those items is not stock counted.');
    const have = new Map((await c.query('SELECT product_id,qty FROM stock WHERE store_id=$1 AND product_id=ANY($2) ORDER BY product_id FOR UPDATE', [b.store, b.lines.map(l => l.pid)])).rows.map(r => [r.product_id, r.qty]));
    if (b.kind === 'transfer') for (const l of b.lines) if ((have.get(l.pid) || 0) < l.qty) throw fail(409, `Only ${have.get(l.pid) || 0} of ${P.get(l.pid).name} in stock here.`);
    const ins = await c.query('INSERT INTO moves(id,store_id,to_id,member_id,data) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [b.id, b.store, b.kind === 'transfer' ? b.to : null, req.me.id, { kind: b.kind, reason: b.reason || '', ref: b.ref || '', lines: b.lines.map(l => ({ pid: l.pid, name: P.get(l.pid).name, qty: l.qty, ...(b.kind === 'count' ? { was: have.get(l.pid) || 0 } : {}) })) }]);
    if (!ins.rowCount) return;
    const d = Object.fromEntries(b.lines.map(l => [l.pid, l.qty])), neg = Object.fromEntries(b.lines.map(l => [l.pid, -l.qty]));
    if (b.kind === 'count') await setStock(c, b.store, d);
    else if (b.kind === 'transfer') { for (const [s, x] of [[b.store, neg], [b.to, d]].sort((x, y) => x[0] < y[0] ? -1 : 1)) await addStock(c, s, x); }
    else await addStock(c, b.store, d);
    if (b.kind === 'receive') { for (const l of b.lines) if (l.cost != null) await c.query('UPDATE products SET cost=$2 WHERE id=$1', [l.pid, l.cost]); if (b.order) await c.query('DELETE FROM orders WHERE id=$1', [b.order]); }
    await tell(c, B, 'state');
  });
  route('PUT', '/api/orders/:id', 'manager', obj({ store: id, sup: str(60), lines: arr(obj({ pid: id, name: str(80), qty: int(1, 1e6), code: str(60) }, ['pid', 'name', 'qty']), 1000, 1) }, ['store', 'lines']), async (c, req) => { const { store, ...data } = req.body; await c.query('INSERT INTO orders(id,store_id,data) VALUES($1,$2,$3) ON CONFLICT(business_id,id) DO UPDATE SET data=$3', [req.params.id, store, data]); await tell(c, req.me.business_id, 'state'); });
  route('DELETE', '/api/orders/:id', 'manager', null, async (c, req) => { await c.query('DELETE FROM orders WHERE id=$1', [req.params.id]); await tell(c, req.me.business_id, 'state'); });

  /* ---------- setup ---------- */
  route('PUT', '/api/stores/:id', 'owner', obj({ name: str(40, 1), addr: str(300), closed: bool }, ['name']), async (c, req) => {
    const b = req.body, sid = req.params.id; if (!/^[\w-]{1,80}$/.test(sid) || sid === 'main' && b.closed) throw fail(400, 'The first store cannot be closed.');
    await c.query('INSERT INTO stores(id,name,addr,closed) VALUES($1,$2,$3,$4) ON CONFLICT(business_id,id) DO UPDATE SET name=$2,addr=$3,closed=$4', [sid, b.name.trim(), b.addr || '', !!b.closed]); await tell(c, req.me.business_id, 'state');
  });
  const fit = obj({ items: str(24, 1), held: str(24, 1), fields: arr(str(30, 1), 8), stock: bool, eat: bool, tables: bool, spot: str(16, 1), spots: int(1, 200) });
  route('PUT', '/api/settings', 'owner', obj({ name: str(60, 1), addr: str(300), reg: bool, vatno: str(20), foot: str(140), float: int(0), low: int(0, 1e6), cashierRefunds: bool, fit }, ['name']), async (c, req) => { await c.query('UPDATE businesses SET settings=settings||$2 WHERE id=$1', [req.me.business_id, req.body]); await tell(c, req.me.business_id, 'state'); });
  route('POST', '/api/industry', 'owner', obj({ type: { enum: Object.keys(INDUSTRIES) }, store: id }, ['type', 'store']), async (c, req) => {
    const { type, store } = req.body, I = INDUSTRIES[type];
    const own = (await c.query('SELECT 1 FROM products WHERE NOT deleted AND NOT sample LIMIT 1')).rowCount, old = (await c.query('UPDATE products SET deleted=true WHERE sample AND NOT deleted')).rowCount;
    await c.query("UPDATE businesses SET settings=(settings-'fit')||$2 WHERE id=$1", [req.me.business_id, { type }]);
    if (!own || old) for (const [name, price, vat, cat, stock, eat, x] of I.s) await saveProduct(c, `${type}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, { name, price, vat, cat, track: stock != null, eat: !!eat, cost: Math.round(price * .45), sup: stock != null ? 'Sample supplier' : '', x: Object.fromEntries((x || []).map((v, i) => [I.fields[i], v])), ...(stock != null ? { stock: { [store]: stock } } : {}) }, true);
    await tell(c, req.me.business_id, 'state');
  });

  app.get('/healthz', async () => { await db.pool.query('SELECT 1'); return { ok: true }; });
  await app.register(fstatic, { root: path('public'), prefix: '/' });
  for (const [root, prefix] of [['shared', '/shared/'], ['node_modules/@fontsource-variable/inter', '/fonts/inter/'], ['node_modules/@fontsource-variable/inter-tight', '/fonts/inter-tight/']]) await app.register(fstatic, { root: path(root), prefix, decorateReply: false });
  app.get('/html5-qrcode.min.js', (req, rep) => rep.sendFile('html5-qrcode.min.js', path('node_modules/html5-qrcode')));
  return app;
}
export { COOKIE };
