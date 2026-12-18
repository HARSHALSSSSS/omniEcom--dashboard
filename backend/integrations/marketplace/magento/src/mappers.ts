import {
  fromMinor, toMinor,
  type InternalOrderStatus, type ListingInput, type ListingIssue, type ListingReportStatus, type ListingStatusReport, type NormalizedOrder, type NormalizedProduct,
} from '@oms/marketplace-core';
import type { MgAddress, MgOrder, MgOrderItem, MgProduct } from './dto';

// ---------------------------------------------------------------- orders
/** Magento states in which an order can no longer be shipped or cancelled */
export const CLOSED = new Set(['canceled', 'closed', 'complete']);
/** the order is still waiting for money (a "pending" order is NOT: cash on delivery and bank transfer orders stay pending until invoiced, and ship fine) */
export const AWAITING_PAYMENT = new Set(['pending_payment', 'payment_review', 'holded']);

const num = (n: number | undefined | null): number => (typeof n === 'number' && Number.isFinite(n) ? n : 0);
/** the lines the seller handles: a configurable product's hidden child line is skipped (its parent line carries the quantity and the price) */
export const lineItems = (o: MgOrder): MgOrderItem[] => o.items.filter((i) => !i.parent_item_id);
const remaining = (i: MgOrderItem): number => num(i.qty_ordered) - num(i.qty_shipped) - num(i.qty_canceled) - num(i.qty_refunded);
/** what is still to be put in a box: physical lines with quantity left */
export const toShip = (o: MgOrder): Array<{ order_item_id: number; qty: number }> =>
  lineItems(o).filter((i) => !i.is_virtual && remaining(i) > 0).map((i) => ({ order_item_id: i.item_id, qty: remaining(i) }));
/** every physical line is shipped (and something was shipped): Magento only says "complete" once the order is ALSO invoiced, a cash-on-delivery order is shipped long before */
const fullyShipped = (o: MgOrder): boolean => {
  const physical = lineItems(o).filter((i) => !i.is_virtual);
  return physical.length > 0 && physical.some((i) => num(i.qty_shipped) > 0) && physical.every((i) => remaining(i) <= 0);
};
const anyShipped = (o: MgOrder): boolean => lineItems(o).some((i) => num(i.qty_shipped) > 0);

/**
 * canceled -> cancelled; closed (fully refunded) -> returned when something had been shipped, else cancelled; complete or every line shipped -> dispatched;
 * everything else (pending, processing, on hold, awaiting payment) -> new.
 */
export function toInternalOrderStatus(o: MgOrder): InternalOrderStatus {
  const s = o.status || o.state;
  if (s === 'canceled' || o.state === 'canceled') return 'cancelled';
  if (s === 'closed' || o.state === 'closed') return anyShipped(o) ? 'returned' : 'cancelled';
  if (s === 'complete' || o.state === 'complete' || fullyShipped(o)) return 'dispatched';
  return 'new';
}

const minorOf = (n: number | undefined | null): number => toMinor(num(n));
/** Magento's order JSON has no timezone: created_at / updated_at are UTC ("2026-12-16 05:41:06") */
export const parseTime = (s: string): Date => new Date(`${s.replace(' ', 'T')}Z`.replace(/ZZ$/, 'Z'));

const nameOf = (a?: MgAddress): string => [a?.firstname, a?.lastname].filter(Boolean).join(' ');
const COD = new Set(['cashondelivery']);
const OFFLINE_UNPAID = new Set(['checkmo', 'banktransfer', 'purchaseorder']);

export function mapOrder(o: MgOrder): NormalizedOrder {
  const lines = lineItems(o);
  const items = lines.map((l) => ({
    externalItemId: String(l.item_id), externalListingId: l.product_id ? String(l.product_id) : undefined, sku: l.sku, title: l.name, quantity: num(l.qty_ordered),
    unitPriceMinor: minorOf(l.price), taxMinor: minorOf(l.tax_amount), discountMinor: Math.abs(minorOf(l.discount_amount)),
  }));
  const ship = o.extension_attributes?.shipping_assignments?.[0]?.shipping?.address;
  const a = ship ?? o.billing_address;
  const method = o.payment?.method ?? '';
  const cod = COD.has(method);
  const status = o.status || o.state;
  const invoiced = lines.some((l) => num(l.qty_invoiced) > 0);
  const unpaid = !invoiced && (AWAITING_PAYMENT.has(status) || OFFLINE_UNPAID.has(method));
  const totalMinor = minorOf(o.grand_total);
  return {
    externalOrderId: String(o.entity_id), status: toInternalOrderStatus(o), marketplaceStatus: status, placedAt: parseTime(o.created_at), currency: o.order_currency_code, totalMinor,
    subtotalMinor: minorOf(o.subtotal), taxMinor: minorOf(o.tax_amount), shippingMinor: minorOf(o.shipping_amount), discountMinor: Math.abs(minorOf(o.discount_amount)),
    buyer: { name: [o.customer_firstname, o.customer_lastname].filter(Boolean).join(' ') || nameOf(o.billing_address) || undefined, email: o.customer_email || o.billing_address?.email || undefined, phone: o.billing_address?.telephone || a?.telephone || undefined },
    shippingAddress: a ? { name: nameOf(a) || undefined, line1: a.street?.[0], line2: a.street?.slice(1).join(', ') || undefined, city: a.city, state: a.region_code || a.region, pincode: a.postcode, country: a.country_id } : undefined,
    payment: { method: cod ? 'cod' : unpaid ? 'unknown' : 'prepaid', status: status === 'canceled' ? 'voided' : status === 'closed' ? 'refunded' : invoiced ? 'paid' : 'pending', ...(cod ? { codAmountMinor: totalMinor } : {}) },
    items, raw: o,
  };
}

// ---------------------------------------------------------------- products / listings
export const toListingStatus = (status: number): ListingReportStatus => (status === 1 ? 'active' : 'inactive');
const attr = (p: MgProduct, code: string): unknown => p.custom_attributes?.find((a) => a.attribute_code === code)?.value;
const asText = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : undefined);

/** the price a shopper pays: the special price while it is below the regular price and inside its date range, else the regular price */
export function sellingPrice(p: MgProduct, now = new Date()): { priceMinor: number; mrpMinor?: number } | undefined {
  if (typeof p.price !== 'number') return undefined;
  const regular = minorOf(p.price);
  const special = asText(attr(p, 'special_price'));
  if (special !== undefined && Number.isFinite(Number(special))) {
    const from = asText(attr(p, 'special_from_date'));
    const to = asText(attr(p, 'special_to_date'));
    const live = (!from || new Date(from.replace(' ', 'T') + 'Z') <= now) && (!to || new Date(to.replace(' ', 'T') + 'Z') >= now);
    const sale = toMinor(Number(special));
    if (live && sale < regular) return { priceMinor: sale, mrpMinor: regular };
  }
  return { priceMinor: regular };
}

export function mapProductReport(p: MgProduct): ListingStatusReport {
  return { externalSku: p.sku, externalListingId: String(p.id), status: toListingStatus(p.status), marketplaceStatus: p.status === 1 ? 'enabled' : 'disabled', issues: [] };
}

/** a configurable (or grouped) product is only a shell around its simple children, which are listed in their own right: they carry the SKU, stock and price */
export const isSellable = (p: MgProduct): boolean => p.type_id !== 'configurable' && p.type_id !== 'grouped';

export function mapProductToProduct(p: MgProduct, site: string): NormalizedProduct {
  const price = sellingPrice(p);
  const cat = asText(Array.isArray(attr(p, 'category_ids')) ? (attr(p, 'category_ids') as unknown[])[0] : undefined) ?? p.extension_attributes?.category_links?.[0]?.category_id;
  const stock = p.extension_attributes?.stock_item;
  return {
    externalListingId: String(p.id), externalSku: p.sku, title: p.name, description: asText(attr(p, 'description')), category: cat ? { id: cat, name: cat } : undefined,
    priceMinor: price?.priceMinor, mrpMinor: price?.mrpMinor, currency: 'INR', quantity: stock && stock.manage_stock !== false && typeof stock.qty === 'number' ? stock.qty : undefined,
    imageUrls: (p.media_gallery_entries ?? []).filter((e) => e.file && !e.disabled).map((e) => `${site}/media/catalog/product${e.file}`), attributes: {},
    status: toListingStatus(p.status), marketplaceStatus: p.status === 1 ? 'enabled' : 'disabled', raw: p,
  };
}

const major = (minor: number): number => Number(fromMinor(minor));

/** the price attributes: selling price below MRP = special price on top of the regular price; otherwise the special price repeats the selling price (so an older, lower special price can never win) */
export const priceAttributes = (priceMinor: number, mrpMinor?: number): { price: number; custom_attributes: Array<{ attribute_code: string; value: string }> } => ({
  price: major(mrpMinor && mrpMinor > priceMinor ? mrpMinor : priceMinor),
  custom_attributes: [{ attribute_code: 'special_price', value: fromMinor(priceMinor) }],
});

/** the request body for POST/PUT products (the caller wraps it in `{ product }`) */
export function buildProduct(i: ListingInput, mode: 'create' | 'update') {
  const p = priceAttributes(i.priceMinor, i.mrpMinor);
  const category = i.marketplaceCategoryId && /^\d+$/.test(i.marketplaceCategoryId) ? [{ attribute_code: 'category_ids', value: [i.marketplaceCategoryId] }] : [];
  return {
    sku: i.externalSku, name: i.title, price: p.price, status: 1,
    ...(mode === 'create' ? { type_id: 'simple', attribute_set_id: 4, visibility: 4 } : {}),
    custom_attributes: [...p.custom_attributes, ...(i.description ? [{ attribute_code: 'description', value: i.description }] : []), ...category],
  };
}

/** Magento answers a rejected product with one message: one issue, attributed to the field it names */
export function issuesFromError(message: string, code?: string, field?: string): ListingIssue[] {
  const attribute = field ?? (/sku/i.test(message) ? 'sku' : /price/i.test(message) ? 'price' : undefined);
  return [{ code: code ?? 'validation_failed', message, attribute, severity: 'error' }];
}
