import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { business, client, fresh, url } from './helpers.js';
let app; before(async () => { app = await fresh(); }); after(() => app.close());
const item = (o = {}) => ({ name: 'Mug', price: 1000, vat: 20, track: true, stock: { main: 10 }, ...o });
const sale = (id, o = {}) => ({ id, store: 'main', lines: [{ pid: 'mug', name: 'Mug', price: 1000, vat: 20, qty: 2 }], pays: [{ m: 'cash', amt: 2000, given: 2500 }], ...o });
const level = async (b, p = 'mug', s = 'main') => (await b.ok('GET', 'state')).levels[s]?.[p];

test('businesses never see or change each other\'s data', async () => {
  const a = await business(app, 'A'), b = await business(app, 'B');
  await a.ok('PUT', 'products/mug', item()); await a.ok('POST', 'sales', sale('s1'));
  const s = await b.ok('GET', 'state'); assert.equal(s.products.length, 0); assert.equal(s.shop.name, 'B'); assert.equal((await b.ok('GET', 'sales')).sales.length, 0);
  await b.ok('DELETE', 'products/mug'); await b.ok('PUT', 'products/mug', item({ name: 'Other', stock: { main: 3 } })); await b.ok('POST', 'sales', sale('s1'));
  assert.equal((await a.ok('GET', 'state')).products[0].name, 'Mug'); assert.equal(await level(a), 8); assert.equal(await level(b), 1);
  assert.equal((await b.call('POST', 'refunds', { id: 'r1', of: 'nope', store: 'main', lines: [{ i: 0, qty: 1 }], method: 'cash' })).status, 404);
  const who = (await a.ok('GET', 'members'))[0].id; assert.equal((await b.call('PUT', 'members/' + who, { name: 'x', role: 'cashier' })).status, 404);
  // even a query with no filter returns nothing without a business
  const c = new pg.Client({ connectionString: url }); await c.connect();
  for (const t of ['products', 'sales', 'stock', 'stores']) assert.equal((await c.query('SELECT * FROM ' + t)).rowCount, 0); await c.end();
});
test('a sale is checked, counted once, and moves stock', async () => {
  const b = await business(app); await b.ok('PUT', 'products/mug', item({ cost: 400 })); await b.ok('PUT', 'settings', { name: 'S', reg: true });
  const [x, y] = await Promise.all([b.ok('POST', 'sales', sale('s1')), b.ok('POST', 'sales', sale('s1'))]);
  assert.equal(x.no, y.no); assert.equal(x.total, 2000); assert.equal(x.change, 500); assert.deepEqual(x.vat, [{ rate: 20, gross: 2000, vat: 333 }]); assert.equal(await level(b), 8);
  assert.equal((await b.call('POST', 'sales', sale('s2', { pays: [{ m: 'cash', amt: 1 }] }))).status, 400);
  assert.equal((await b.call('POST', 'sales', sale('s3', { store: 'nowhere' }))).status, 400); assert.equal(await level(b), 8);
  // a till with an old price is accepted, because the money has been taken, but marked
  const old = await b.ok('POST', 'sales', sale('s4', { lines: [{ pid: 'mug', name: 'Mug', price: 900, vat: 20, qty: 1 }], pays: [{ m: 'card', amt: 900 }] })); assert.equal(old.lines[0].list, 1000);
});
test('many tills selling at once keep the right stock', async () => {
  const b = await business(app); await b.ok('PUT', 'products/mug', item({ stock: { main: 100 } }));
  await Promise.all(Array.from({ length: 30 }, (_, i) => b.ok('POST', 'sales', sale('c' + i)))); assert.equal(await level(b), 40);
});
test('refunds cannot exceed the sale', async () => {
  const b = await business(app); await b.ok('PUT', 'products/mug', item()); await b.ok('POST', 'sales', sale('s1'));
  const ref = (id, qty) => b.call('POST', 'refunds', { id, of: 's1', store: 'main', lines: [{ i: 0, qty }], method: 'cash', restock: true });
  const rs = await Promise.all([ref('r1', 2), ref('r2', 2)]); assert.deepEqual(rs.map(r => r.status).sort(), [200, 409]); assert.equal(await level(b), 10);
  assert.equal((await b.ok('GET', 'cash?store=main&from=0')).cash, 0); assert.equal((await b.ok('GET', 'sales')).sales.find(s => s.id === 's1').refunded[0], 2);
});
test('deliveries, counts and transfers', async () => {
  const b = await business(app); await b.ok('PUT', 'products/mug', item()); await b.ok('PUT', 'stores/leeds', { name: 'Leeds' });
  await b.ok('PUT', 'orders/o1', { store: 'main', lines: [{ pid: 'mug', name: 'Mug', qty: 5 }] });
  const go = o => b.call('POST', 'moves', { store: 'main', lines: [{ pid: 'mug', qty: 5, cost: 450 }], ...o });
  assert.equal((await go({ id: 'm1', kind: 'receive', order: 'o1' })).status, 200); await go({ id: 'm1', kind: 'receive', order: 'o1' });
  let s = await b.ok('GET', 'state'); assert.equal(s.levels.main.mug, 15); assert.equal(s.products[0].cost, 450); assert.equal(s.orders.length, 0);
  assert.equal((await go({ id: 'm2', kind: 'transfer', to: 'leeds', lines: [{ pid: 'mug', qty: 16 }] })).status, 409);
  await go({ id: 'm3', kind: 'transfer', to: 'leeds' }); await go({ id: 'm4', kind: 'count', lines: [{ pid: 'mug', qty: 7 }] }); await go({ id: 'm5', kind: 'adjust', reason: 'Damaged', lines: [{ pid: 'mug', qty: -1 }] });
  s = await b.ok('GET', 'state'); assert.equal(s.levels.main.mug, 6); assert.equal(s.levels.leeds.mug, 5); assert.equal(s.moves.find(m => m.kind === 'count').lines[0].was, 10);
});
test('roles, PINs and access', async () => {
  const b = await business(app); await b.ok('PUT', 'products/mug', item({ cost: 400 }));
  await b.ok('POST', 'members', { name: 'Cas', role: 'cashier', pin: '1234' }); assert.equal((await b.call('POST', 'members', { name: 'Max', role: 'manager', pin: '1234' })).status, 400);
  const [own, cas] = await b.ok('GET', 'members'); assert.equal((await b.call('PUT', 'members/' + own.id, { name: 'Olu', role: 'cashier', email: b.email })).status, 400);
  assert.equal((await b.call('POST', 'switch', { member: cas.id, pin: '9999' })).status, 401); await b.ok('POST', 'switch', { member: cas.id, pin: '1234' });
  const s = await b.ok('GET', 'state'); assert.equal(s.me.role, 'cashier'); assert.equal(s.products[0].cost, undefined);
  await b.ok('POST', 'sales', sale('s1')); assert.equal((await b.ok('GET', 'sales?from=' + (Date.now() - 1000 * 60))).sales[0].by, 'Cas');
  for (const [m, p, body] of [['PUT', 'products/x', item()], ['DELETE', 'products/mug'], ['GET', 'members'], ['PUT', 'settings', { name: 'x' }], ['GET', 'sales?from=0'], ['POST', 'refunds', { id: 'r', of: 's1', store: 'main', lines: [{ i: 0, qty: 1 }], method: 'cash' }]]) assert.equal((await b.call(m, p, body)).status, 403, p);
  for (let i = 0; i < 5; i++) await b.call('POST', 'switch', { member: cas.id, pin: '0000' }); assert.equal((await b.call('POST', 'switch', { member: cas.id, pin: '1234' })).status, 429);
  const o = client(app); await o.ok('POST', 'login', { email: b.email.toUpperCase(), password: 'correct horse' }); await o.ok('PUT', 'members/' + cas.id, { name: 'Cas', role: 'cashier', active: false }); assert.equal((await b.call('GET', 'state')).status, 401);
});
test('signing in and requests from other sites', async () => {
  const b = await business(app), c = client(app); assert.equal((await c.call('GET', 'state')).status, 401);
  assert.equal((await b.call('POST', 'sales', sale('x'), { 'x-pos': '' })).status, 403);
  for (let i = 0; i < 10; i++) await c.call('POST', 'login', { email: b.email, password: 'wrong wrong' }); assert.equal((await c.call('POST', 'login', { email: b.email, password: 'correct horse' })).status, 429);
  await b.ok('POST', 'logout', {}); assert.equal((await b.call('GET', 'state')).status, 401);
});
test('one open order cannot be taken by two tills', async () => {
  const b = await business(app), h = { name: 'Table 4', store: 'main', table: 4, lines: [{ name: 'Soup', price: 500, vat: 20, qty: 1 }] };
  await b.ok('PUT', 'held/h1', h); assert.equal((await b.call('PUT', 'held/h2', h)).status, 409);
  assert.deepEqual((await Promise.all([b.call('DELETE', 'held/h1'), b.call('DELETE', 'held/h1')])).map(r => r.status).sort(), [200, 409]);
});
test('industry samples, imports and barcodes', async () => {
  const b = await business(app); await b.ok('POST', 'industry', { type: 'clothing', store: 'main' }); let s = await b.ok('GET', 'state'); assert.equal(s.products.length, 8); assert.ok(s.levels.main);
  await b.ok('PUT', 'products/tie', item({ code: '501', cost: 900 })); assert.equal((await b.call('PUT', 'products/tie2', item({ code: '501' }))).status, 409);
  await b.ok('POST', 'import', { store: 'main', items: [{ name: 'Tie', price: 2600, vat: 20, code: '501', stock: null }, { name: 'Belt', price: 1800, vat: 20, stock: 4, track: true }] });
  await b.ok('POST', 'industry', { type: 'cafe', store: 'main' }); s = await b.ok('GET', 'state'); const tie = s.products.find(p => p.id === 'tie'); assert.equal(tie.price, 2600); assert.equal(tie.cost, 900); assert.equal(tie.track, true); assert.equal(s.products.filter(p => p.sample).length, 10);
});
test('a forgotten password: the link works once, for the right person, and signs other devices out', async () => {
  const { build } = await import('../server/app.js'), sent = [], a = await build({ url, publicUrl: 'https://pos.test', send: async m => { sent.push(m); } });
  const until = async n => { for (let i = 0; sent.length < n; i++) { assert.ok(i < 200, 'no email'); await new Promise(r => setTimeout(r, 10)); } return sent[n - 1]; }, token = m => m.text.match(/https:\/\/pos\.test\/#reset=([\w-]{43})\n/)[1];
  try {
    const b = await business(a), c = client(a), reset = (t, password = 'a brand new one') => c.call('POST', 'reset', { token: t, password });
    assert.deepEqual(await c.call('POST', 'forgot', { email: 'nobody@example.com' }), { status: 200, body: { ok: true } }); // says nothing about who has an account
    await c.ok('POST', 'forgot', { email: b.email.toUpperCase() }); const old = token(await until(1)); assert.equal(sent[0].to, b.email);
    await c.ok('POST', 'forgot', { email: b.email }); const t = token(await until(2)); assert.equal((await reset(old)).status, 400); // only the latest link works
    assert.equal((await reset(t, 'short')).status, 400); assert.equal((await reset(t)).status, 200); await until(3);
    assert.equal((await c.ok('GET', 'state')).shop.name, 'Shop'); assert.equal((await b.call('GET', 'state')).status, 401); assert.equal((await reset(t)).status, 400);
    assert.equal((await b.call('POST', 'login', { email: b.email, password: 'correct horse' })).status, 401); await b.ok('POST', 'login', { email: b.email, password: 'a brand new one' });
    // out of date, or sent to an address the account no longer uses
    const db = new pg.Client({ connectionString: url }); await db.connect();
    await c.ok('POST', 'forgot', { email: b.email }); const late = token(await until(4)); await db.query("UPDATE resets SET expires_at=now()-interval '1 second'"); assert.equal((await reset(late)).status, 400);
    const d = await business(a); await c.ok('POST', 'forgot', { email: d.email }); const moved = token(await until(5)); await db.query('UPDATE members SET email=$1 WHERE email=$2', ['new@example.com', d.email]); await db.end(); assert.equal((await reset(moved)).status, 400);
    for (let i = 0; i < 5; i++) await c.ok('POST', 'forgot', { email: 'new@example.com' }); await until(8); await new Promise(r => setTimeout(r, 100)); assert.equal(sent.length, 8); // three an hour to one address
  } finally { await a.close(); }
  assert.equal((await client(app).call('POST', 'forgot', { email: 'x@example.com' })).status, 404); // no mail account set up
});
test('sign-ups can be limited to people with a code', async () => {
  const { build } = await import('../server/app.js'), a = await build({ url, signupCode: 'sesame' });
  try {
    const c = client(a), who = { business: 'X', name: 'Y', email: 'invited@example.com', password: 'correct horse' };
    assert.equal((await c.call('POST', 'signup', who)).status, 403); assert.equal((await c.call('POST', 'signup', { ...who, code: 'sesame' })).status, 200);
  } finally { await a.close(); }
});
