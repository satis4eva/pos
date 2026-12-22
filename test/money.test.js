import assert from 'node:assert/strict';
import test from 'node:test';
import { refundNet, totals, vatOf, vatRate } from '../shared/money.js';
test('a discount is shared to the penny', () => {
  for (const disc of [{ t: '%', v: 10 }, { t: '%', v: 33.3 }, { t: '£', v: 101 }, null]) {
    const t = totals([{ price: 333, qty: 1 }, { price: 1, qty: 7 }, { price: 999, qty: 3 }], disc);
    assert.equal(t.net.reduce((a, b) => a + b), t.total); assert.ok(t.net.every(n => n >= 0));
  }
  assert.equal(totals([{ price: 100, qty: 1 }], { t: '£', v: 500 }).total, 0);
});
test('VAT is taken out of the price by rate', () => assert.deepEqual(vatOf([{ vat: 20, net: 1200 }, { vat: 0, net: 500 }, { vat: 5, net: 105 }]).map(v => v.vat), [5, 200]));
test('food eaten in is standard rated', () => {
  const pie = { vat: 0, eat: true };
  assert.equal(vatRate(pie, { reg: true, eat: true, mode: 'in' }), 20); assert.equal(vatRate(pie, { reg: true, eat: true, mode: 'out' }), 0); assert.equal(vatRate({ vat: 20 }, { reg: false }), 0);
});
test('part refunds add up to the whole', () => { const l = { net: 1000, qty: 3 }; assert.equal(refundNet(l, 0, 1) + refundNet(l, 1, 1) + refundNet(l, 2, 1), 1000); });
