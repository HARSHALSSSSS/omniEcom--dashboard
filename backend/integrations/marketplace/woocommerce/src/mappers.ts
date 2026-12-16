import {
  fromMinor, toMinor,
  type InternalOrderStatus, type ListingInput, type ListingIssue, type ListingReportStatus, type ListingStatusReport, type NormalizedOrder, type NormalizedProduct,
} from '@oms/marketplace-core';
import type { WcAddress, WcMeta, WcOrder, WcProduct } from './dto';

// ---------------------------------------------------------------- orders
/** order states that are not real orders yet (a cart in checkout, a draft): never imported */
export const NOT_AN_ORDER = new Set(['checkout-draft', 'auto-draft', 'draft', 'trash']);
/** states a seller can no longer ship or cancel */
export const CLOSED = new Set(['completed', 'cancelled', 'refunded', 'failed', 'trash']);

/**
 * WooCommerce has no shipment tracking in core: "completed" is the seller saying the order is done, so it is the platform's "dispatched".
 * pending / on-hold (awaiting payment) and processing (paid, to be fulfilled) are all "new"; failed and cancelled are cancelled;
 * refunded is "returned" when the order had been completed, else cancelled.
 */
export function toInternalOrderStatus(o: Pick<WcOrder, 'status' | 'date_completed_gmt'>): InternalOrderStatus {
  switch (o.status) {
    case 'completed': return 'dispatched';
    case 'cancelled': case 'failed': return 'cancelled';
    case 'refunded': return o.date_completed_gmt ? 'returned' : 'cancelled';
    default: return 'new';
  }
}

const PAYMENT_STATUS: Record<string, string> = { pending: 'pending', 'on-hold': 'pending', processing: 'paid', completed: 'paid', refunded: 'refunded', cancelled: 'voided', failed: 'failed' };
const isCod = (o: WcOrder): boolean => o.payment_method === 'cod' || /cash on delivery|\bcod\b/i.test(o.payment_method_title ?? '');

const meta = (o: { meta_data?: WcMeta[] }, key: string): unknown => o.meta_data?.find((m) => m.key === key)?.value;
/** tracking written by this platform, or by the common "WooCommerce Shipment Tracking" plugin */
export function trackingOf(o: WcOrder): { number: string; carrier: string } | undefined {
  const number = meta(o, '_oms_tracking_number');
  if (typeof number === 'string' && number) return { number, carrier: String(meta(o, '_oms_tracking_carrier') ?? '') };
  const plugin = meta(o, '_wc_shipment_tracking_items');
  const first = Array.isArray(plugin) ? (plugin[0] as { tracking_number?: string; tracking_provider?: string; custom_tracking_provider?: string } | undefined) : undefined;
  return first?.tracking_number ? { number: first.tracking_number, carrier: first.tracking_provider || first.custom_tracking_provider || '' } : undefined;
}

const nameOf = (a?: WcAddress): string => [a?.first_name, a?.last_name].filter(Boolean).join(' ');

/**
 * WooCommerce stores line values WITHOUT tax (subtotal before discounts, total after) whether or not the shop shows prices with tax,
 * so unit price = subtotal / quantity, discount = subtotal - total and the line carries its own tax. `totalMinor` is always WooCommerce's own total.
 */
export function mapOrder(o: WcOrder): NormalizedOrder {
  const items = o.line_items.map((l) => ({
    externalItemId: String(l.id), externalListingId: String(l.variation_id || l.product_id) || undefined, sku: l.sku ?? '', title: l.name, quantity: l.quantity,
    unitPriceMinor: l.quantity > 0 ? Math.round(toMinor(l.subtotal) / l.quantity) : 0, taxMinor: toMinor(l.total_tax), discountMinor: Math.max(0, toMinor(l.subtotal) - toMinor(l.total)),
  }));
  const a = o.shipping?.address_1 || o.shipping?.city ? o.shipping : o.billing;
  const cod = isCod(o);
  const totalMinor = toMinor(o.total);
  const tracking = trackingOf(o);
  const unpaid = o.status === 'pending' || o.status === 'on-hold';
  return {
    externalOrderId: String(o.id), status: toInternalOrderStatus(o), marketplaceStatus: o.status, placedAt: new Date(`${o.date_created_gmt}Z`.replace(/ZZ?$/, 'Z')), currency: o.currency, totalMinor,
    subtotalMinor: o.line_items.reduce((n, l) => n + toMinor(l.subtotal), 0), taxMinor: toMinor(o.total_tax), shippingMinor: toMinor(o.shipping_total), discountMinor: toMinor(o.discount_total),
    buyer: { name: nameOf(o.billing) || nameOf(o.shipping) || undefined, email: o.billing?.email || undefined, phone: o.billing?.phone || o.shipping?.phone || undefined },
    shippingAddress: a ? { name: nameOf(a) || undefined, line1: a.address_1, line2: a.address_2 || undefined, city: a.city, state: a.state, pincode: a.postcode, country: a.country } : undefined,
    payment: { method: cod ? 'cod' : unpaid ? 'unknown' : 'prepaid', status: PAYMENT_STATUS[o.status] ?? o.status, ...(cod ? { codAmountMinor: totalMinor } : {}) },
    items, raw: tracking ? { ...o, tracking } : o,
  };
}

// ---------------------------------------------------------------- products / listings
export const toListingStatus = (s: string): ListingReportStatus => (s === 'publish' ? 'active' : s === 'pending' ? 'pending' : 'inactive');

/** our listing = one SKU: a simple product, or one variation of a variable product */
export function mapProductReport(p: WcProduct): ListingStatusReport {
  return { externalSku: p.sku || String(p.id), externalListingId: String(p.id), status: toListingStatus(p.status), marketplaceStatus: p.status, issues: [] };
}

export function mapProductToProduct(p: WcProduct, parent?: WcProduct): NormalizedProduct {
  const price = p.price || p.regular_price;
  const mrp = p.regular_price && toMinor(p.regular_price) > toMinor(price) ? toMinor(p.regular_price) : undefined;
  const cat = (p.categories ?? parent?.categories)?.[0];
  return {
    externalListingId: String(p.id), externalSku: p.sku, title: p.name || parent?.name || p.sku, description: p.description || parent?.description || undefined, barcode: p.global_unique_id || undefined,
    category: cat ? { id: String(cat.id), name: cat.name } : undefined, priceMinor: price ? toMinor(price) : undefined, mrpMinor: mrp, currency: 'INR',
    quantity: p.manage_stock ? (p.stock_quantity ?? 0) : undefined, imageUrls: (p.images.length ? p.images : (parent?.images ?? [])).map((i) => i.src), attributes: {},
    status: toListingStatus(p.status), marketplaceStatus: p.status, raw: p,
  };
}

/** selling price below MRP = sale price on top of the regular price; otherwise the selling price is the regular price */
export const priceFields = (priceMinor: number, mrpMinor?: number): { regular_price: string; sale_price: string } =>
  mrpMinor && mrpMinor > priceMinor ? { regular_price: fromMinor(mrpMinor), sale_price: fromMinor(priceMinor) } : { regular_price: fromMinor(priceMinor), sale_price: '' };

/** the request body for POST/PUT products */
export function buildProduct(i: ListingInput, mode: 'create' | 'update') {
  const category = i.marketplaceCategoryId && /^\d+$/.test(i.marketplaceCategoryId) ? [{ id: Number(i.marketplaceCategoryId) }] : undefined;
  return {
    name: i.title, ...(mode === 'create' ? { type: 'simple' } : {}), status: 'publish', sku: i.externalSku, ...priceFields(i.priceMinor, i.mrpMinor),
    description: i.description ?? '', ...(i.barcode ? { global_unique_id: i.barcode } : {}),
    ...(i.quantity !== undefined ? { manage_stock: true, stock_quantity: i.quantity } : {}),
    ...(category ? { categories: category } : {}), ...(i.imageUrls?.length ? { images: i.imageUrls.map((src) => ({ src })) } : {}),
  };
}

/** WooCommerce answers a rejected product with one message ("Invalid or duplicated SKU."): one issue, attributed to the field it names */
export function issuesFromError(message: string, code?: string, field?: string): ListingIssue[] {
  const attribute = field ?? (/sku/i.test(`${code} ${message}`) ? 'sku' : /price/i.test(`${code} ${message}`) ? 'price' : undefined);
  return [{ code: 'validation_failed', message, attribute, severity: 'error' }];
}
