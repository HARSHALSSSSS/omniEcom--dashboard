/* eslint-disable @typescript-eslint/no-explicit-any -- marketplace wire payloads are untyped JSON */
import {
  fromMinor, SimulatedTransport, SimulatedWorld, simJson, type SimBehavior, type SimOrder, type SimProduct, type SimRequest, type SimSeller,
} from '@oms/marketplace-core';
import type { WcOrder, WcProduct } from './dto';
import { sign, SIGNATURE_HEADER } from './webhooks';

/**
 * In-process WooCommerce SANDBOX over a shared `SimulatedWorld`: one store per seller (the seller id is the sub-domain of `<seller>.wc-sandbox.example`),
 * spoken in the REST v3 paths and JSON the connector's real client uses. It proves OUR code, not WooCommerce's behaviour.
 *
 * Sandbox credentials: siteUrl `https://<seller>.wc-sandbox.example`, consumerKey `ck_sandbox_<seller>`, consumerSecret `cs_sandbox_<seller>`.
 * A READ-ONLY key (`ck_readonly_<seller>` / `cs_readonly_<seller>`) is rejected on writes with 401 `woocommerce_rest_cannot_*`, as WooCommerce does.
 * The last two SEEDED catalogue products are the variations of ONE variable product (id 900001); a SKU search returns simple products only (the safe
 * assumption: variations are then found through their parent). Native order words: processing | on-hold | completed | cancelled | refunded.
 */
const BASE = '/wp-json/wc/v3';
const PARENT_ID = 900_001;
const PAGE_MAX = 100;

/** the SKUs of the seeded products that are variations of the variable product (fixed at seeding: products created later are simple) */
const VARIATION_SKUS = new WeakMap<SimSeller, Set<string>>();
export const wooWorld = new SimulatedWorld((s) => {
  s.seedCatalog(8, { skuPrefix: `WOO-${s.id}`, categoryId: 'default', brand: 'SandboxBrand' });
  for (const p of s.products.values()) p.attributes = {};
  VARIATION_SKUS.set(s, new Set([...s.products.values()].sort((a, b) => idOf(a.listingId) - idOf(b.listingId)).slice(-2).map((p) => p.sku)));
});
wooWorld.publishDelayPolls = 0;

const idOf = (text: string): number => Number(/(\d+)$/.exec(text)?.[1] ?? 0);
const money = (minor: number): string => fromMinor(minor);
const gmt = (d: Date): string => d.toISOString().slice(0, 19);
const byId = (a: SimProduct, b: SimProduct) => idOf(a.listingId) - idOf(b.listingId);

const toProduct = (p: SimProduct, variation = false): WcProduct => ({
  id: idOf(p.listingId), parent_id: variation ? PARENT_ID : 0, name: p.title, type: variation ? 'variation' : 'simple', status: p.status === 'inactive' ? (variation ? 'private' : 'draft') : 'publish', sku: p.sku,
  description: p.description ?? '', price: money(p.priceMinor), regular_price: money(p.mrpMinor ?? p.priceMinor), sale_price: p.mrpMinor ? money(p.priceMinor) : '', manage_stock: true, stock_quantity: p.quantity,
  stock_status: p.quantity > 0 ? 'instock' : 'outofstock', images: p.imageUrls.map((src, i) => ({ id: i + 1, src })), categories: p.categoryId && p.categoryId !== 'default' ? [{ id: 15, name: p.categoryId }] : [],
  date_modified_gmt: gmt(p.updatedAt), global_unique_id: p.barcode ?? '',
});

const toOrder = (o: SimOrder): WcOrder => {
  const done = o.status === 'completed' || o.status === 'refunded';
  const lines = o.items.map((i) => ({ i, subtotal: i.unitPriceMinor * i.quantity }));
  const tax = o.items.reduce((n, i) => n + i.taxMinor, 0);
  const total = lines.reduce((n, l) => n + l.subtotal - l.i.discountMinor, 0) + tax;
  const [first = '', ...rest] = o.buyer.name.split(' ');
  const address = { first_name: first, last_name: rest.join(' '), address_1: o.address.line1, address_2: '', city: o.address.city, state: o.address.state, postcode: o.address.pincode, country: o.address.country };
  return {
    id: idOf(o.id), number: String(idOf(o.id)), status: o.status, currency: o.currency, date_created_gmt: gmt(o.placedAt), date_modified_gmt: gmt(o.updatedAt), date_completed_gmt: done ? gmt(o.updatedAt) : null,
    date_paid_gmt: o.payment.method === 'cod' ? null : gmt(o.placedAt), total: money(total), total_tax: money(tax), shipping_total: '0.00', discount_total: money(o.items.reduce((n, i) => n + i.discountMinor, 0)), prices_include_tax: false,
    payment_method: o.payment.method === 'cod' ? 'cod' : 'razorpay', payment_method_title: o.payment.method === 'cod' ? 'Cash on delivery' : 'Razorpay',
    billing: { ...address, email: o.buyer.email, phone: o.buyer.phone }, shipping: { ...address, phone: o.buyer.phone },
    line_items: lines.map(({ i, subtotal }) => ({ id: idOf(i.itemId) + 500_000, name: i.title, product_id: 0, variation_id: 0, quantity: i.quantity, sku: i.sku, price: money(i.unitPriceMinor), subtotal: money(subtotal), total: money(subtotal - i.discountMinor), subtotal_tax: money(i.taxMinor), total_tax: money(i.taxMinor), taxes: [] })),
    meta_data: o.tracking ? [{ key: '_oms_tracking_number', value: o.tracking.number }, { key: '_oms_tracking_carrier', value: o.tracking.carrier }] : [],
  };
};

const err = (status: number, code: string, message: string, params?: Record<string, string>) => simJson(status, { code, message, data: { status, ...(params ? { params } : {}) } });
const page = (rows: any[], req: SimRequest) => {
  const per = Math.min(Number(req.query.per_page ?? 10), PAGE_MAX);
  const n = Math.max(1, Number(req.query.page ?? 1));
  return simJson(200, rows.slice((n - 1) * per, n * per), { 'x-wp-total': String(rows.length), 'x-wp-totalpages': String(Math.max(1, Math.ceil(rows.length / per))) });
};

export function createWooSimulator(world: SimulatedWorld = wooWorld): SimulatedTransport {
  const KEY = /^ck_(sandbox|readonly)_(.+)$/;
  const sellerOf = (req: SimRequest): { seller: SimSeller; readOnly: boolean } | null => {
    const m = /^Basic (.+)$/.exec(req.headers.authorization ?? '');
    if (!m) return null;
    const [key = '', secret = ''] = Buffer.from(m[1]!, 'base64').toString('utf8').split(':');
    const k = KEY.exec(key);
    if (!k || secret !== `cs_${k[1]}_${k[2]}`) return null;
    return { seller: world.seller(k[2]!), readOnly: k[1] === 'readonly' };
  };
  const split = (seller: SimSeller) => {
    const v = VARIATION_SKUS.get(seller) ?? new Set<string>();
    const all = [...seller.products.values()].sort(byId);
    return { simple: all.filter((p) => !v.has(p.sku)), variations: all.filter((p) => v.has(p.sku)) };
  };
  const productById = (seller: SimSeller, id: string): SimProduct | undefined => split(seller).simple.find((p) => String(idOf(p.listingId)) === id);
  const variationById = (seller: SimSeller, id: string): SimProduct | undefined => split(seller).variations.find((p) => String(idOf(p.listingId)) === id);
  const parentOf = (seller: SimSeller): WcProduct => ({
    id: PARENT_ID, parent_id: 0, name: 'Sandbox Variable Product', type: 'variable', status: 'publish', sku: '', price: '', regular_price: '', sale_price: '', manage_stock: false, stock_quantity: null, images: [],
    categories: [], variations: split(seller).variations.map((p) => idOf(p.listingId)), date_modified_gmt: gmt(world.now()),
  });
  const orderById = (seller: SimSeller, id: string): SimOrder | undefined => [...seller.orders.values()].find((o) => String(idOf(o.id)) === id);
  /** what a read-only key may not do */
  const guardWrite = (req: SimRequest, readOnly: boolean) => (readOnly && req.method !== 'GET' ? err(401, req.path.includes('/orders') ? 'woocommerce_rest_cannot_edit' : 'woocommerce_rest_cannot_create', 'Sorry, you are not allowed to do that.') : null);

  const t = new SimulatedTransport((req) => {
    const auth = sellerOf(req);
    if (!auth) return err(401, 'woocommerce_rest_authentication_error', 'Consumer key is invalid.');
    const fault = auth.seller.checkBehavior();
    if (fault) return { ...fault, body: { code: fault.status === 401 ? 'woocommerce_rest_authentication_error' : 'simulated_failure', message: fault.status === 401 ? 'Consumer key is invalid.' : 'Simulated failure', data: { status: fault.status } } };
    return guardWrite(req, auth.readOnly);
  });
  const S = (req: SimRequest): SimSeller => sellerOf(req)!.seller;
  const notes = new Map<string, string[]>();

  t.on('GET', `${BASE}/system_status`, (req) => {
    const id = S(req).id.toLowerCase();
    return simJson(200, { environment: { site_url: `https://${id}.wc-sandbox.example`, home_url: `https://${id}.wc-sandbox.example`, version: '9.4.0', wp_version: '6.7' }, settings: { currency: 'INR' } });
  });

  // ---- products
  t.on('GET', `${BASE}/products`, (req) => {
    const seller = S(req);
    let rows: WcProduct[] = [...split(seller).simple.map((p) => toProduct(p)), parentOf(seller)];
    if (req.query.sku) rows = rows.filter((r) => r.sku === req.query.sku);
    if (req.query.type) rows = rows.filter((r) => r.type === req.query.type);
    return page(rows, req);
  });
  t.on('GET', `${BASE}/products/:id`, (req) => {
    const seller = S(req);
    if (req.params.id === String(PARENT_ID)) return simJson(200, parentOf(seller));
    const p = productById(seller, req.params.id!);
    return p ? simJson(200, toProduct(p)) : err(404, 'woocommerce_rest_product_invalid_id', 'Invalid ID.');
  });
  t.on('POST', `${BASE}/products`, (req) => {
    const seller = S(req);
    const b = req.body ?? {};
    const sku = String(b.sku ?? '');
    if (sku && seller.products.has(sku)) return err(400, 'product_invalid_sku', 'Invalid or duplicated SKU.', { sku: 'Invalid or duplicated SKU.' });
    if (b.regular_price !== undefined && b.regular_price !== '' && !(Number(b.regular_price) >= 0)) return err(400, 'rest_invalid_param', 'Invalid parameter(s): regular_price', { regular_price: 'Invalid parameter.' });
    if (!sku) return err(400, 'product_invalid_sku', 'A SKU is required for this platform.', { sku: 'required' });
    const now = world.now();
    const price = Math.round(Number(b.sale_price || b.regular_price || 0) * 100);
    const next: SimProduct = {
      listingId: `${seller.id}-L${1000 + seller.products.size + 1 + Math.floor(Math.random() * 1_000_000)}`, sku, title: String(b.name ?? sku), description: b.description || undefined, brand: undefined, barcode: b.global_unique_id || undefined,
      categoryId: 'default', priceMinor: price, mrpMinor: b.sale_price ? Math.round(Number(b.regular_price) * 100) : undefined, currency: 'INR', quantity: b.manage_stock ? Number(b.stock_quantity ?? 0) : 0,
      status: b.status === 'draft' || b.status === 'private' ? 'inactive' : 'active', issues: [], attributes: {}, imageUrls: Array.isArray(b.images) ? b.images.map((i: any) => String(i.src)) : [], pendingPolls: 0, createdAt: now, updatedAt: now,
    };
    seller.products.set(sku, next);
    return simJson(201, toProduct(next));
  });
  const apply = (seller: SimSeller, p: SimProduct, b: any, variation: boolean) => {
    if (b.stock_quantity !== undefined && !(Number.isInteger(b.stock_quantity) && b.stock_quantity >= 0)) return err(400, 'rest_invalid_param', 'Invalid parameter(s): stock_quantity', { stock_quantity: 'Invalid parameter.' });
    for (const k of ['regular_price', 'sale_price'] as const) if (b[k] !== undefined && b[k] !== '' && !(Number(b[k]) >= 0)) return err(400, 'rest_invalid_param', `Invalid parameter(s): ${k}`, { [k]: 'Invalid parameter.' });
    if (b.sku !== undefined && b.sku !== p.sku && seller.products.has(String(b.sku))) return err(400, 'product_invalid_sku', 'Invalid or duplicated SKU.', { sku: 'Invalid or duplicated SKU.' });
    if (b.name !== undefined && !variation) p.title = String(b.name);
    if (b.description !== undefined) p.description = String(b.description) || undefined;
    if (b.regular_price !== undefined || b.sale_price !== undefined) {
      const regular = b.regular_price !== undefined ? Math.round(Number(b.regular_price || 0) * 100) : (p.mrpMinor ?? p.priceMinor);
      const sale = b.sale_price !== undefined ? (b.sale_price === '' ? 0 : Math.round(Number(b.sale_price) * 100)) : (p.mrpMinor ? p.priceMinor : 0);
      if (sale) { p.priceMinor = sale; p.mrpMinor = regular; } else { p.priceMinor = regular; p.mrpMinor = undefined; }
    }
    if (b.status !== undefined) p.status = b.status === 'publish' ? 'active' : 'inactive';
    if (Array.isArray(b.images)) p.imageUrls = b.images.map((i: any) => String(i.src));
    if (b.global_unique_id !== undefined) p.barcode = b.global_unique_id || undefined;
    if (b.sku !== undefined && b.sku !== p.sku) { seller.products.delete(p.sku); p.sku = String(b.sku); seller.products.set(p.sku, p); }
    if (b.stock_quantity !== undefined) seller.setQuantity(p.sku, b.stock_quantity);
    p.updatedAt = world.now();
    return simJson(200, toProduct(p, variation));
  };
  t.on('PUT', `${BASE}/products/:id`, (req) => {
    const seller = S(req);
    const p = productById(seller, req.params.id!);
    return p ? apply(seller, p, req.body ?? {}, false) : err(404, 'woocommerce_rest_product_invalid_id', 'Invalid ID.');
  });
  t.on('GET', `${BASE}/products/:pid/variations`, (req) => (req.params.pid === String(PARENT_ID) ? page(split(S(req)).variations.map((p) => toProduct(p, true)), req) : err(404, 'woocommerce_rest_product_invalid_id', 'Invalid parent ID.')));
  t.on('PUT', `${BASE}/products/:pid/variations/:id`, (req) => {
    const seller = S(req);
    const p = req.params.pid === String(PARENT_ID) ? variationById(seller, req.params.id!) : undefined;
    return p ? apply(seller, p, req.body ?? {}, true) : err(404, 'woocommerce_rest_product_variation_invalid_id', 'Invalid ID.');
  });

  // ---- orders
  t.on('GET', `${BASE}/orders`, (req) => {
    const after = req.query.modified_after ? new Date(req.query.modified_after) : null;
    return page([...S(req).orders.values()].sort((a, b) => idOf(a.id) - idOf(b.id)).filter((o) => !after || o.updatedAt >= after).map(toOrder), req);
  });
  t.on('GET', `${BASE}/orders/:id`, (req) => {
    const o = orderById(S(req), req.params.id!);
    return o ? simJson(200, toOrder(o)) : err(404, 'woocommerce_rest_shop_order_invalid_id', 'Invalid ID.');
  });
  t.on('PUT', `${BASE}/orders/:id`, (req) => {
    const seller = S(req);
    const o = orderById(seller, req.params.id!);
    if (!o) return err(404, 'woocommerce_rest_shop_order_invalid_id', 'Invalid ID.');
    const b = req.body ?? {};
    const num = b.meta_data?.find((m: any) => m.key === '_oms_tracking_number')?.value;
    if (num) o.tracking = { number: String(num), carrier: String(b.meta_data.find((m: any) => m.key === '_oms_tracking_carrier')?.value ?? '') };
    if (b.status !== undefined) {
      if (!['pending', 'processing', 'on-hold', 'completed', 'cancelled', 'refunded', 'failed'].includes(b.status)) return err(400, 'rest_invalid_param', 'Invalid parameter(s): status', { status: 'Invalid parameter.' });
      seller.setOrderStatus(o.id, b.status);
    }
    return simJson(200, toOrder(o));
  });
  t.on('POST', `${BASE}/orders/:id/notes`, (req) => {
    const o = orderById(S(req), req.params.id!);
    if (!o) return err(404, 'woocommerce_rest_order_invalid_id', 'Invalid ID.');
    notes.set(o.id, [...(notes.get(o.id) ?? []), String(req.body?.note ?? '')]);
    return simJson(201, { id: 1, note: req.body?.note, customer_note: Boolean(req.body?.customer_note) });
  });
  (t as any).notes = notes;
  return t;
}

export const wooSimulator = createWooSimulator();

export const wooControl = {
  world: wooWorld,
  transport: wooSimulator,
  setBehavior: (sellerId: string, b: SimBehavior) => { wooWorld.seller(sellerId).behavior = { ...b }; },
  calls: (sellerId: string) => wooWorld.seller(sellerId).calls,
  placeOrder: (sellerId: string, items: Array<{ sku: string; quantity: number }>, o: { cod?: boolean; status?: string } = {}) =>
    wooWorld.seller(sellerId).placeOrder(items, { initialStatus: o.status ?? 'processing', idPrefix: 'WOO', payment: o.cod ? { method: 'cod' } : { method: 'prepaid' } }),
  setOrderStatus: (sellerId: string, orderId: string, status: string) => wooWorld.seller(sellerId).setOrderStatus(orderId, status),
  order: (sellerId: string, orderId: string) => wooWorld.seller(sellerId).orders.get(orderId),
  listing: (sellerId: string, sku: string) => wooWorld.seller(sellerId).products.get(sku),
  /** order notes the connector added (tracking, cancellation reason) */
  notes: (orderId: string): string[] => (wooSimulator as any).notes.get(orderId) ?? [],
  /** a webhook as WooCommerce would POST it: raw body plus the signature header */
  signedWebhook: (secret: string, topic: string, body: unknown) => {
    const raw = JSON.stringify(body);
    return { rawBody: raw, headers: { [SIGNATURE_HEADER]: sign(secret, raw), 'x-wc-webhook-topic': topic, 'x-wc-webhook-id': '12', 'x-wc-webhook-delivery-id': `dlv-${Math.random().toString(36).slice(2, 10)}`, 'content-type': 'application/json' } };
  },
  /** the order in WooCommerce's own JSON (for building webhook bodies) */
  orderJson: (sellerId: string, orderId: string): WcOrder => toOrder(wooWorld.seller(sellerId).orders.get(orderId)!),
  reset: () => { wooWorld.reset(); wooWorld.publishDelayPolls = 0; (wooSimulator as any).notes.clear(); },
};
