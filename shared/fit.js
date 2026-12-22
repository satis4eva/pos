import { INDUSTRIES } from './industries.js';
/** The industry gives the starting point; what a business saved in Setup wins. */
export function fitOf(settings) {
  const i = INDUSTRIES[settings.type] || INDUSTRIES.shop;
  return { n: i.n, items: i.items, held: i.held, eat: !!i.eat, tables: !!i.tables, stock: !!i.stock, spot: i.spot || 'Table', spots: i.spots || 12, fields: i.fields, ...(settings.fit || {}) };
}
