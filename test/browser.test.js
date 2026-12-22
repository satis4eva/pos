// The main journeys in a real browser, against a real server and database. Set SHOTS to a folder to keep screenshots.
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { SMTPServer } from 'smtp-server';
import { mailer } from '../server/mail.js';
import { fresh } from './helpers.js';
let app, browser, base; const png = fileURLToPath(new URL('barcode.png', import.meta.url));
// a real mail server that keeps what it is sent
const inbox = [], post = new SMTPServer({ authOptional: true, disabledCommands: ['STARTTLS'], onData(s, _, done) { let t = ''; s.on('data', d => t += d).on('end', () => { inbox.push(t); done(); }); } });
before(async () => {
  await new Promise(r => post.listen(0, '127.0.0.1', r)); const opts = { send: mailer({ SMTP_HOST: '127.0.0.1', SMTP_PORT: post.server.address().port, MAIL_FROM: 'POS <pos@example.com>' }) };
  app = await fresh(opts); base = await app.listen({ port: 0, host: '127.0.0.1' }); browser = await chromium.launch(); });
after(async () => { await browser.close(); await app.close(); post.close(); });

async function till(name, size = { width: 1200, height: 760 }) {
  const ctx = await browser.newContext({ viewport: size, locale: 'en-GB' }), p = await ctx.newPage(), errors = []; p.setDefaultTimeout(8000);
  p.on('pageerror', e => errors.push(e.message)); p.on('console', m => /Content Security|Refused/.test(m.text()) && errors.push(m.text())); await p.goto(base);
  const h = { ctx, p, errors, c: s => p.click(s), t: s => p.textContent(s), tile: n => p.click(`.tile:has-text("${n}")`), go: v => p.click(`nav a[href="#${v}"]`), save: () => p.click('#dlg .end .dark'),
    shot: n => process.env.SHOTS && p.screenshot({ path: `${process.env.SHOTS}/${n}.png` }), state: () => p.evaluate(() => fetch('/api/state').then(r => r.json())), closed: () => p.waitForFunction(() => !document.querySelector('#dlg').open), saved: () => p.waitForFunction(() => document.querySelector('#saved')?.textContent === 'Saved', null, { timeout: 15000 }),
    login: async (email, pw = 'correct horse') => { await p.fill('#g-email', email); await p.fill('#g-pw', pw); await p.click('#g-go'); await p.waitForSelector('#gate', { state: 'hidden' }); } };
  if (name) { await p.click('#g-alt'); await p.fill('#g-biz', name); await p.fill('#g-name', 'Olu'); await h.shot('gate'); await h.login(name.toLowerCase() + '@example.com'); }
  return h;
}

test('a café: sign up, sell, refund, go offline, hand over', async () => {
  const h = await till('Beans'), { p, c, t, tile, go } = h;
  await c('.pick [data-v=cafe]'); await p.waitForSelector('.tile:has-text("Flat white")');
  await go('shop-details'); await p.check('#s-reg'); await p.fill('#s-float', '100'); await c('#sform>button'); await p.waitForSelector('#toast:has-text("Setup saved")');
  await c('[data-a=person]:not([data-v])'); await p.fill('#t-name', 'Asha'); await p.fill('#t-pin', '1234'); await h.save(); await p.waitForSelector('#team:has-text("Asha")'); await h.shot('setup');
  await go('till'); await c('[data-v=in]'); await p.selectOption('#who', 'Asha'); await tile('Butter croissant'); await tile('Butter croissant'); await tile('Flat white');
  await c('[data-a=disc]'); await c('[data-a=pct][data-v="10"]'); assert.equal(await t('#sum'), '£7.74'); await h.shot('till');
  await c('#payb'); await p.fill('#amt', '10'); await c('#dlg .go'); await h.saved(); assert.match(await t('.rcpt'), /VAT at 20%£1\.29/); assert.match(await t('.rcpt'), /Asha/); await h.shot('receipt');
  assert.equal((await h.state()).levels.main['cafe-butter-croissant'], 10); await c('[data-a=shut]');
  await go('sales'); await c('#slist [data-a=view]'); await c('[data-a=refund]'); await p.fill('#r0', '1'); await c('#dlg .go'); await p.waitForSelector('.rcpt:has-text("Refund")'); await c('[data-a=shut]');
  await p.locator('#slist tr:not(:has-text("Refund")) [data-a=view]').last().click(); await c('[data-a=refund]'); await c('[data-a=rall]'); await c('#dlg .go'); await p.waitForSelector('.rcpt:has-text("−£5.40")'); await c('[data-a=shut]'); await p.waitForSelector('.fig:has-text("£0.00")');
  // offline: the sale waits on the device, survives a restart of the connection, and arrives once
  await go('till'); await h.ctx.setOffline(true); await tile('Cheese scone'); await c('#payb'); await c('#dlg .go'); await p.waitForSelector('#saved.bad'); await c('[data-a=shut]'); assert.match(await t('.tile:has-text("Cheese scone")'), /4 left/);
  await h.ctx.setOffline(false); await p.waitForFunction(() => fetch('/api/state').then(r => r.json()).then(s => s.levels.main['cafe-cheese-scone'] === 4), null, { timeout: 20000, polling: 500 });
  await p.waitForSelector('#note', { state: 'hidden', timeout: 20000 });
  await go('sales'); await c('[data-a=cashup]'); assert.match(await t('.due'), /£102\.95/); await p.fill('#k-v', '100'); await h.save(); await p.waitForSelector('#toast:has-text("Cash-up saved")');
  // a cashier takes over and only sees the till and today's sales
  await c('#me'); await p.fill('#w-pin', '1234'); await c('#dlg form .dark'); await p.waitForSelector('#me:has-text("Asha")'); assert.equal(await p.locator('nav a:visible').count(), 2);
  assert.deepEqual(h.errors, []);
});

test('two tills and two stores stay in step, with stock control and scanning', async () => {
  const h = await till('Threads'), { p, c, t, go } = h;
  await c('.pick [data-v=clothing]'); await p.waitForSelector('.tile:has-text("Wool scarf")');
  await go('shop-details'); await p.fill('#s-fields', 'Size, Colour, Season start date'); await p.fill('#s-items', 'Garments'); await c('#sform>button'); await p.waitForSelector('nav:has-text("Garments")');
  await go('products'); await c('#products [data-a=edit]'); assert.equal(await p.getAttribute('#x-2', 'type'), 'date'); await p.fill('#p-name', 'Silk <i>tie'); await p.fill('#p-price', '25'); await p.fill('#p-code', '5012345678900'); await p.fill('#p-cost', '9'); await p.fill('#p-sup', 'Tie Co'); await p.fill('#p-stock', '6'); await h.save(); await p.waitForSelector('td:has-text("Silk <i>tie")');
  await c('[data-a=imp]'); await p.fill('#i-text', 'Name\tPrice\tVAT\tBarcode\tStock\tSize\tSupplier\nBelt, brown\t£18.00\t20\t111222\t4\tL\tTie Co\nBad\tx\t20\t\t\t\t\nTie\t26.00\t20\t5012345678900\t\t\t'); await h.save(); await p.waitForSelector('#toast:has-text("2 items imported. Skipped rows 3")');
  await go('shop-details'); await c('[data-a=store]:not([data-v])'); await p.fill('#st-name', 'Leeds'); await h.save(); await p.waitForSelector('#store:not([hidden])');
  let s = await h.state(); const id = n => s.products.find(x => x.name === n).id, tie = id('Tie'), leeds = s.stores.find(x => x.name === 'Leeds').id;
  // a second till signs in; a scanned photo adds the item there
  const h2 = await till(); await h2.login('threads@example.com'); await h2.c('[data-a=camtill]'); await h2.p.setInputFiles('#camfile', png); await h2.p.waitForSelector('#camsay:has-text("Tie added")'); await h2.c('[data-a=camstop]');
  await h2.c('#payb'); await h2.c('[data-a=card]'); await h2.saved(); await h2.c('[data-a=shut]');
  await go('stock'); await p.waitForFunction(() => /Tie[^]*5/.test([...document.querySelectorAll('#sttab tr')].find(r => r.cells[0].textContent.startsWith('Tie'))?.cells[1].textContent.replace(/^/, 'Tie')));
  await p.waitForSelector('[data-a=order][data-v="Tie Co"]'); await c('[data-a=order][data-v="Tie Co"]'); await p.waitForSelector('[data-a=ordrec]'); await h.shot('stock'); await c('[data-a=ordrec]'); await p.fill('#kq-0', '10'); await p.fill('#kq-1', '10');
  await p.fill('#k-find', '999888777'); await p.press('#k-find', 'Enter'); await c('[data-a=newcode]'); await p.fill('#p-name', 'Socks'); await p.fill('#p-price', '6'); await h.save(); await p.waitForSelector('.sheet:has-text("Socks")'); assert.equal(await p.inputValue('#kq-0'), '10'); await h.save(); await p.waitForSelector('#toast:has-text("Delivery saved")');
  await c('#trb'); await p.fill('#k-find', 'socks'); await c('[data-a=sheetadd]'); await h.save(); await p.waitForSelector('#toast:has-text("Transfer saved")');
  await c('[data-v=count]'); await p.fill('#k-find', '5012345678900'); await p.press('#k-find', 'Enter'); await p.fill('#kq-0', '20'); await h.save(); await p.waitForSelector('#toast:has-text("Stock count saved")');
  s = await h.state(); assert.equal(s.orders.length, 0); assert.equal(s.levels.main[tie], 20); assert.equal(s.levels.main[id('Belt, brown')], 14); assert.equal(s.levels.main[id('Socks')], 0); assert.equal(s.levels[leeds][id('Socks')], 1);
  // the other till sees it, sells it in Leeds, and the report splits by store
  await h2.p.selectOption('#store', leeds); await h2.tile('Socks'); await h2.c('#payb'); await h2.c('#dlg .go'); await h2.saved(); await go('sales'); await p.waitForSelector('h3:has-text("Takings by store")'); await h.shot('sales'); await p.selectOption('#rstore', leeds); await p.waitForSelector('.fig:has-text("£6.00")');
  // open bays: one till saves an order, the other reopens it
  await go('shop-details'); await c('[data-a=types]'); await c('#dlg [data-v=garage]'); await h.closed(); await go('till'); await p.waitForSelector('.tile:has-text("Oil filter")'); await c('#holdb'); await c('[data-a=table][data-v="4"]'); await h.tile('Oil filter'); await c('#holdb'); await c('[data-a=table][data-v="4"]'); await p.waitForSelector('#toast:has-text("Saved to bay 4")');
  await h2.c('[data-a=shut]'); await h2.p.selectOption('#store', 'main'); await h2.c('#holdb'); await h2.p.waitForSelector('[data-a=table].dark'); await h2.c('[data-a=table][data-v="4"]'); await h2.p.waitForFunction(() => document.querySelector('#sum').textContent === '£8.50'); await h2.c('[data-a=clear]');
  for (const v of ['till', 'sales', 'products', 'stock', 'shop-details']) for (const width of [360, 700]) {
    await p.setViewportSize({ width, height: 740 }); await p.evaluate(v => { location.hash = v; }, v); await p.waitForTimeout(80); if (width === 360) await h.shot('phone-' + v);
    assert.ok(await p.evaluate(() => Math.max(document.documentElement.scrollWidth - innerWidth, ...[...document.querySelectorAll('main>section:not([hidden])')].map(e => e.scrollWidth - e.clientWidth))) <= 0, v + ' is too wide at ' + width);
  }
  assert.deepEqual([...h.errors, ...h2.errors], []);
});

test('a till reloads and sells with no connection, and forgets the business on sign-out', async () => {
  const h = await till('Corner'), { p, c, t, tile } = h; await c('.pick [data-v=shop]'); await p.waitForSelector('.tile:has-text("Stoneware mug")');
  await p.evaluate(() => navigator.serviceWorker.ready); await h.ctx.setOffline(true); await p.reload();
  await p.waitForSelector('#note:has-text("Offline")'); await tile('Stoneware mug'); assert.equal(await t('#sum'), '£12.00'); await c('#payb'); await c('#dlg .go'); await p.waitForSelector('#saved.bad'); await c('[data-a=shut]');
  await p.reload(); await p.waitForSelector('.tile:has-text("Stoneware mug")'); await h.ctx.setOffline(false);
  await p.waitForFunction(() => fetch('/api/state').then(r => r.json()).then(s => s.levels.main['shop-stoneware-mug'] === 8), null, { timeout: 20000, polling: 500 }); await p.waitForSelector('#note', { state: 'hidden', timeout: 20000 });
  await p.waitForFunction(() => localStorage.getItem(Object.keys(localStorage).find(k => k.endsWith('-outbox'))) === '[]');
  await c('#me'); await c('[data-a=logout]'); await p.waitForSelector('#gate:not([hidden])'); assert.equal(await p.evaluate(() => localStorage.getItem('pos-state')), null);
  await h.ctx.setOffline(true); await p.reload(); await p.waitForSelector('#note:has-text("No connection")'); assert.equal(await p.locator('.tile').count(), 0); assert.deepEqual(h.errors, []);
});

test('someone who forgot their password chooses a new one from the email', async () => {
  const h = await till('Forgetful', { width: 390, height: 780 }), { p } = h; await p.waitForSelector('.pick'); await h.ctx.clearCookies(); await p.reload();
  await p.click('#g-forgot'); assert.equal(await p.isVisible('#g-pw'), false); await p.fill('#g-email', 'forgetful@example.com'); await h.shot('forgot'); await p.click('#g-go'); await p.waitForSelector('#g-say:has-text("on its way")'); assert.equal(await p.isVisible('#g-go'), false);
  for (let i = 0; !inbox.length && i < 100; i++) await p.waitForTimeout(50); const mail = inbox[0].replace(/=\r\n/g, '').replace(/=3D/g, '='); assert.match(mail, /From: POS <pos@example.com>/);
  await p.goto('about:blank'); await p.goto(base + mail.match(/\/#reset=[\w-]+/)[0]); assert.equal(await p.isVisible('#g-email'), false); await h.shot('reset');
  await p.fill('#g-pw', 'short'); await p.click('#g-go'); await p.waitForSelector('#g-err:has-text("10 characters")'); await p.fill('#g-pw', 'a brand new one'); await p.click('#g-go'); await p.waitForSelector('#gate', { state: 'hidden' });
  assert.equal((await h.state()).shop.name, 'Forgetful'); assert.equal(new URL(p.url()).hash, ''); assert.deepEqual(h.errors, []);
});
