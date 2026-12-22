/* Money is whole pence. Prices include VAT. The browser and the server both use this file, so a till and the server always agree. */

/** Totals for a basket. A discount {t:'%'|'£', v} is shared across the lines to the exact penny. */
export function totals(lines, disc) {
  const raw = lines.map(l => l.price * l.qty), sub = raw.reduce((a, b) => a + b, 0);
  const off = !disc ? 0 : Math.min(sub, disc.t === '%' ? Math.round(sub * disc.v / 100) : disc.v);
  let run = 0, given = 0;
  const net = raw.map(g => { run += g; const upto = sub ? Math.round(off * run / sub) : 0, x = g - (upto - given); given = upto; return x; });
  return { sub, off, net, total: sub - off };
}

/** VAT contained in lines that carry {vat, net}, grouped by rate. */
export function vatOf(lines) {
  const by = {};
  for (const l of lines) by[l.vat] = (by[l.vat] || 0) + l.net;
  return Object.entries(by).filter(([r]) => +r).map(([r, gross]) => ({ rate: +r, gross, vat: Math.round(gross * r / (100 + +r)) }));
}

/** The VAT rate that applies to an item: served food is standard rated when eaten in. */
export const vatRate = (item, { reg, eat, mode }) => !reg ? 0 : eat && mode === 'in' && item.eat ? 20 : item.vat;

/** What to give back for qty of a sold line when `before` were already refunded. Parts always add up to the whole. */
export const refundNet = (l, before, qty) => Math.round(l.net * (before + qty) / l.qty) - Math.round(l.net * before / l.qty);

/** The same receipt number on the till and the server, from the sale's own time and id. */
export function receiptNo(ts, id) {
  const d = new Date(ts).toISOString().replace(/\D/g, '');
  return `${d.slice(2, 8)}-${d.slice(8, 14)}-${id.slice(-4).toUpperCase()}`;
}
