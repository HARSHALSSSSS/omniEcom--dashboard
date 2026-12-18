/* eslint-disable @typescript-eslint/no-explicit-any -- marketplace wire payloads are untyped JSON */
import {
  fromMinor, SimulatedTransport, SimulatedWorld, simJson, type SimBehavior, type SimOrder, type SimProduct, type SimRequest, type SimSeller,
} from '@oms/marketplace-core';
import type { MgOrder, MgProduct } from './dto';

/**
 * In-process Magento SANDBOX over a shared `SimulatedWorld`: one store per seller (the seller id is the sub-domain of `<seller>.mg-sandbox.example`),
 * spoken in the REST paths and JSON the connector's real client uses (`/rest/V1/...` and `/rest/<store>/V1/...`). It proves OUR code, not Magento's behaviour:
 * the error texts of the stock calls and the order JSON follow the REST reference but were not checked against a live store.
 *
 * Sandbox tokens: `mg_sandbox_<seller>` (full access), `mg_readonly_<seller>` (writes refused with a 401 naming the missing ACL resource, as Magento does),
 * `mg_noorders_<seller>` (no access to sales). The catalogue holds simple products plus one configurable "shell" product, which the connector must not list.
 * Orders use Magento's own status words: pending | processing | holded | pending_payment | canceled | closed | complete.
 * Like Magento, POSTing a product with an existing SKU updates it, and an order only becomes `complete` when it is shipped AND invoiced
 * (a prepaid order is invoiced; a cash-on-delivery one is not, so it stays `pending` after it ships).
 */
const PAGE_MAX = 100;
const CONFIGURABLE_ID = 900_001;

export const magentoWorld = new SimulatedWorld((s) => {
  s.seedCatalog(8, { skuPrefix: `MG-${s.id}`, categoryId: 'default', brand: 'SandboxBrand' });
  for (const p of s.products.values()) p.attributes = {};
});
magentoWorld.publishDelayPolls = 0;

const idOf = (text: string): number => Number(/(\d+)$/.exec(text)?.[1] ?? 0);
const major = (minor: number): number => Number(fromMinor(minor));
const stamp = (d: Date): string => d.toISOString().slice(0, 19).replace('T', ' ');
const byId = (a: SimProduct, b: SimProduct) => idOf(a.listingId) - idOf(b.listingId);

/** the regular and special price Magento keeps apart (the world keeps the resulting selling price and MRP) */
const PRICES = new WeakMap<SimProduct, { regular: number; special?: number; seenPrice: number; seenMrp?: number }>();
const priceState = (p: SimProduct) => {
  let s = PRICES.get(p);
  // the world's own price fields are the truth when something else (a test, a seed) changed them since we last looked
  if (!s || s.seenPrice !== p.priceMinor || s.seenMrp !== p.mrpMinor) { s = { regular: p.mrpMinor ?? p.priceMinor, special: p.mrpMinor ? p.priceMinor : undefined, seenPrice: p.priceMinor, seenMrp: p.mrpMinor }; PRICES.set(p, s); }
  return s;
};
const applyPrice = (p: SimProduct) => {
  const s = priceState(p);
  if (s.special !== undefined && s.special < s.regular) { p.priceMinor = s.special; p.mrpMinor = s.regular; } else { p.priceMinor = s.regular; p.mrpMinor = undefined; }
  s.seenPrice = p.priceMinor; s.seenMrp = p.mrpMinor;
};

/** what was shipped per order item, and the shipments themselves */
/* keyed by the order object: order ids repeat from seller to seller */
const SHIPPED = new WeakMap<SimOrder, Map<string, number>>();
const SHIPMENTS = new WeakMap<SimOrder, Array<{ id: number; tracks: Array<{ track_number: string; title: string; carrier_code: string }> }>>();
const COMMENTS = new WeakMap<SimOrder, string[]>();
const MSI_OFF = new Set<string>();
let shipmentSeq = 1;

const toProduct = (p: SimProduct, msi: boolean): MgProduct => {
  const s = priceState(p);
  return {
    id: idOf(p.listingId), sku: p.sku, name: p.title, attribute_set_id: 4, price: major(s.regular), status: p.status === 'inactive' ? 2 : 1, visibility: 4, type_id: 'simple', created_at: stamp(p.createdAt), updated_at: stamp(p.updatedAt),
    extension_attributes: { stock_item: { qty: p.quantity, is_in_stock: p.quantity > 0, manage_stock: true }, category_links: p.categoryId && p.categoryId !== 'default' ? [{ category_id: p.categoryId }] : [] },
    custom_attributes: [
      ...(s.special !== undefined ? [{ attribute_code: 'special_price', value: fromMinor(s.special) }] : []),
      ...(p.description ? [{ attribute_code: 'description', value: p.description }] : []),
    ],
    media_gallery_entries: p.imageUrls.map((_, i) => ({ file: `/s/a/sample-${i + 1}.jpg`, media_type: 'image', disabled: false })),
    ...(msi ? {} : {}),
  };
};
const configurableShell = (): MgProduct => ({ id: CONFIGURABLE_ID, sku: 'MG-CONFIGURABLE', name: 'Sandbox Configurable Shell', price: 0, status: 1, type_id: 'configurable', custom_attributes: [] });

const STATE_OF: Record<string, string> = { pending: 'new', processing: 'processing', holded: 'holded', pending_payment: 'pending_payment', canceled: 'canceled', closed: 'closed', complete: 'complete' };
const isInvoiced = (o: SimOrder): boolean => o.payment.method === 'prepaid' && !['pending', 'pending_payment', 'holded', 'canceled'].includes(o.status);

const toOrder = (o: SimOrder): MgOrder => {
  const shipped = SHIPPED.get(o);
  const invoiced = isInvoiced(o);
  const lines = o.items.map((i) => ({ i, row: i.unitPriceMinor * i.quantity }));
  const tax = o.items.reduce((n, i) => n + i.taxMinor, 0);
  const discount = o.items.reduce((n, i) => n + i.discountMinor, 0);
  const subtotal = lines.reduce((n, l) => n + l.row, 0);
  const [first = '', ...rest] = o.buyer.name.split(' ');
  const address = { firstname: first, lastname: rest.join(' '), street: [o.address.line1], city: o.address.city, region: o.address.state, region_code: o.address.state, postcode: o.address.pincode, country_id: o.address.country, telephone: o.buyer.phone };
  return {
    entity_id: idOf(o.id), increment_id: String(idOf(o.id)).padStart(9, '0'), state: STATE_OF[o.status] ?? o.status, status: o.status, order_currency_code: o.currency, created_at: stamp(o.placedAt), updated_at: stamp(o.updatedAt),
    grand_total: major(subtotal - discount + tax), subtotal: major(subtotal), tax_amount: major(tax), shipping_amount: 0, discount_amount: -major(discount),
    customer_email: o.buyer.email, customer_firstname: first, customer_lastname: rest.join(' '), billing_address: { ...address, email: o.buyer.email },
    payment: { method: o.payment.method === 'cod' ? 'cashondelivery' : 'razorpay' }, extension_attributes: { shipping_assignments: [{ shipping: { address, method: 'flatrate_flatrate' } }] },
    items: lines.map(({ i, row }) => ({
      item_id: idOf(i.itemId) + 700_000, sku: i.sku, name: i.title, product_id: 1, product_type: 'simple', parent_item_id: null, qty_ordered: i.quantity, qty_shipped: shipped?.get(i.itemId) ?? 0,
      qty_canceled: o.status === 'canceled' ? i.quantity : 0, qty_refunded: o.status === 'closed' ? i.quantity : 0, qty_invoiced: invoiced ? i.quantity : 0,
      price: major(i.unitPriceMinor), row_total: major(row), tax_amount: major(i.taxMinor), discount_amount: -major(i.discountMinor),
    })),
  };
};

const err = (status: number, message: string, parameters?: unknown) => simJson(status, { message, ...(parameters !== undefined ? { parameters } : {}) });
const NOT_AUTHORIZED = (resource: string) => err(401, "The consumer isn't authorized to access %resources.", { resources: resource });
const NO_PRODUCT = () => err(404, "The product that was requested doesn't exist. Verify the product and try again.");
const NO_ORDER = (id: string) => err(404, 'The entity that was requested doesn\'t exist. Verify the entity and try again.', { id });

interface Criteria { filters: Array<{ field: string; value: string; condition: string }>; page: number; size: number }
function criteria(req: SimRequest): Criteria {
  const groups = new Map<string, { field?: string; value?: string; condition?: string }>();
  for (const [k, v] of Object.entries(req.query)) {
    const m = /^searchCriteria\[filter_groups\]\[(\d+)\]\[filters\]\[(\d+)\]\[(field|value|condition_type)\]$/.exec(k);
    if (!m) continue;
    const g = groups.get(`${m[1]}.${m[2]}`) ?? {};
    if (m[3] === 'field') g.field = v; else if (m[3] === 'value') g.value = v; else g.condition = v;
    groups.set(`${m[1]}.${m[2]}`, g);
  }
  return {
    filters: [...groups.values()].filter((g) => g.field && g.value !== undefined).map((g) => ({ field: g.field!, value: g.value!, condition: g.condition ?? 'eq' })),
    page: Math.max(1, Number(req.query['searchCriteria[currentPage]'] ?? 1)), size: Math.min(Number(req.query['searchCriteria[pageSize]'] ?? PAGE_MAX), PAGE_MAX),
  };
}
const paged = (rows: any[], c: Criteria) => simJson(200, { items: rows.slice((c.page - 1) * c.size, c.page * c.size), search_criteria: { page_size: c.size, current_page: c.page }, total_count: rows.length });

export function createMagentoSimulator(world: SimulatedWorld = magentoWorld): SimulatedTransport {
  const TOKEN = /^mg_(sandbox|readonly|noorders)_(.+)$/;
  const sellerOf = (req: SimRequest): { seller: SimSeller; kind: string } | null => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    const k = m ? TOKEN.exec(m[1]!) : null;
    return k ? { seller: world.seller(k[2]!), kind: k[1]! } : null;
  };
  const S = (req: SimRequest): SimSeller => sellerOf(req)!.seller;
  const msi = (seller: SimSeller): boolean => !MSI_OFF.has(seller.id);
  const productBySku = (seller: SimSeller, sku: string): SimProduct | undefined => seller.products.get(sku);
  const orderById = (seller: SimSeller, id: string): SimOrder | undefined => [...seller.orders.values()].find((o) => String(idOf(o.id)) === id);

  const t = new SimulatedTransport((req) => {
    const auth = sellerOf(req);
    if (!auth) return NOT_AUTHORIZED('self');
    const fault = auth.seller.checkBehavior();
    if (fault) return { ...fault, body: { message: fault.status === 401 ? "The consumer isn't authorized to access %resources." : 'Simulated failure', ...(fault.status === 401 ? { parameters: { resources: 'self' } } : {}) } };
    const sales = /\/(orders|order)(\/|$)/.test(req.path);
    if (auth.kind === 'noorders' && sales) return NOT_AUTHORIZED('Magento_Sales::sales_order');
    if (auth.kind === 'readonly' && req.method !== 'GET') return NOT_AUTHORIZED(sales ? 'Magento_Sales::ship' : 'Magento_Catalog::products');
    return null;
  });
  /** every route answers on `/rest/V1/...` and on `/rest/<store view>/V1/...` */
  const on = (method: string, path: string, h: (req: SimRequest) => any) => { t.on(method, `/rest/V1${path}`, h); t.on(method, `/rest/:store/V1${path}`, h); };

  // ---- products
  on('GET', '/products', (req) => {
    const seller = S(req);
    const c = criteria(req);
    let rows: MgProduct[] = [...seller.products.values()].sort(byId).map((p) => toProduct(p, msi(seller)));
    rows.push(configurableShell());
    for (const f of c.filters) if (f.field === 'sku' && f.condition === 'eq') rows = rows.filter((r) => r.sku === f.value);
    return paged(rows, c);
  });
  on('GET', '/products/:sku', (req) => {
    const seller = S(req);
    if (req.params.sku === 'MG-CONFIGURABLE') return simJson(200, configurableShell());
    const p = productBySku(seller, req.params.sku!);
    return p ? simJson(200, toProduct(p, msi(seller))) : NO_PRODUCT();
  });
  const save = (seller: SimSeller, existing: SimProduct | undefined, b: any, sku: string) => {
    if (!existing && (typeof b.name !== 'string' || !b.name)) return err(400, '"%fieldName" is required. Enter and try again.', { fieldName: 'name' });
    if (b.price !== undefined && !(Number(b.price) >= 0)) return err(400, 'Invalid value of "%value" provided for the %fieldName field.', { fieldName: 'price', value: b.price });
    const attrs: Record<string, unknown> = Object.fromEntries((b.custom_attributes ?? []).map((a: any) => [a.attribute_code, a.value]));
    if (attrs.special_price !== undefined && !(Number(attrs.special_price) >= 0)) return err(400, 'Invalid value of "%value" provided for the %fieldName field.', { fieldName: 'special_price', value: attrs.special_price });
    const now = world.now();
    const p: SimProduct = existing ?? {
      listingId: `${seller.id}-L${1000 + seller.products.size + 1 + Math.floor(Math.random() * 1_000_000)}`, sku, title: String(b.name), categoryId: 'default', priceMinor: 0, currency: 'INR', quantity: 0, status: 'active', issues: [], attributes: {}, imageUrls: [],
      pendingPolls: 0, createdAt: now, updatedAt: now,
    };
    const s = priceState(p);
    if (b.name !== undefined) p.title = String(b.name);
    if (b.price !== undefined) s.regular = Math.round(Number(b.price) * 100);
    if (attrs.special_price !== undefined) s.special = attrs.special_price === '' || attrs.special_price === null ? undefined : Math.round(Number(attrs.special_price) * 100);
    if (attrs.description !== undefined) p.description = String(attrs.description) || undefined;
    if (b.status !== undefined) p.status = b.status === 1 ? 'active' : 'inactive';
    const category = (attrs.category_ids as string[] | undefined)?.[0];
    if (category) p.categoryId = category;
    applyPrice(p);
    p.updatedAt = now;
    seller.products.set(sku, p);
    return simJson(200, toProduct(p, msi(seller)));
  };
  // POST with an existing SKU updates that product (Magento does the same)
  on('POST', '/products', (req) => { const b = req.body?.product ?? {}; return typeof b.sku === 'string' && b.sku ? save(S(req), S(req).products.get(b.sku), b, b.sku) : err(400, '"%fieldName" is required. Enter and try again.', { fieldName: 'sku' }); });
  on('PUT', '/products/:sku', (req) => {
    const seller = S(req);
    const p = productBySku(seller, req.params.sku!);
    return p ? save(seller, p, req.body?.product ?? {}, p.sku) : NO_PRODUCT();
  });

  // ---- stock: MSI source items, and the single-stock API of a store without MSI
  on('POST', '/inventory/source-items', (req) => {
    const seller = S(req);
    if (!msi(seller)) return err(404, 'Request does not match any route.');
    const rows: any[] = req.body?.sourceItems ?? [];
    for (const r of rows) {
      if (r.source_code !== 'default') return err(400, 'Requested source "%1" does not exist', [r.source_code]);
      if (!seller.products.has(r.sku)) return err(400, 'Could not save Source Item: the product with SKU "%1" does not exist', [r.sku]);
      if (!(Number.isFinite(Number(r.quantity)) && Number(r.quantity) >= 0)) return err(400, 'Invalid value of "%value" provided for the %fieldName field.', { fieldName: 'quantity', value: r.quantity });
    }
    for (const r of rows) seller.setQuantity(r.sku, Number(r.quantity));
    return simJson(200, []);
  });
  on('GET', '/inventory/source-items', (req) => {
    const seller = S(req);
    if (!msi(seller)) return err(404, 'Request does not match any route.');
    const c = criteria(req);
    const sku = c.filters.find((f) => f.field === 'sku')?.value;
    return paged([...seller.products.values()].filter((p) => !sku || p.sku === sku).map((p) => ({ sku: p.sku, source_code: 'default', quantity: p.quantity, status: p.quantity > 0 ? 1 : 0 })), c);
  });
  on('PUT', '/products/:sku/stockItems/:id', (req) => {
    const seller = S(req);
    const p = productBySku(seller, req.params.sku!);
    if (!p) return NO_PRODUCT();
    const q = Number(req.body?.stockItem?.qty);
    if (!(Number.isFinite(q) && q >= 0)) return err(400, 'Invalid value of "%value" provided for the %fieldName field.', { fieldName: 'qty', value: req.body?.stockItem?.qty });
    seller.setQuantity(p.sku, q);
    return simJson(200, 1);
  });

  // ---- orders
  on('GET', '/orders', (req) => {
    const c = criteria(req);
    let rows = [...S(req).orders.values()].sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime());
    for (const f of c.filters) {
      if (f.field === 'updated_at') {
        const at = new Date(`${f.value.replace(' ', 'T')}Z`).getTime();
        rows = rows.filter((o) => (f.condition === 'gteq' ? Math.floor(o.updatedAt.getTime() / 1000) * 1000 >= at : Math.floor(o.updatedAt.getTime() / 1000) * 1000 > at));
      } else if (f.field === 'status') rows = rows.filter((o) => o.status === f.value);
    }
    return paged(rows.map(toOrder), c);
  });
  on('GET', '/orders/:id', (req) => { const o = orderById(S(req), req.params.id!); return o ? simJson(200, toOrder(o)) : NO_ORDER(req.params.id!); });
  on('POST', '/order/:id/ship', (req) => {
    const seller = S(req);
    const o = orderById(seller, req.params.id!);
    if (!o) return NO_ORDER(req.params.id!);
    if (['canceled', 'closed', 'complete'].includes(o.status)) return err(400, "The order doesn't allow a shipment to be created.");
    const shipped = SHIPPED.get(o) ?? new Map<string, number>();
    const asked: Array<{ order_item_id: number; qty: number }> = req.body?.items?.length ? req.body.items : o.items.map((i) => ({ order_item_id: idOf(i.itemId) + 700_000, qty: i.quantity - (shipped.get(i.itemId) ?? 0) }));
    for (const a of asked) {
      const item = o.items.find((i) => idOf(i.itemId) + 700_000 === a.order_item_id);
      if (!item) return err(400, 'Order item %1 does not exist', [a.order_item_id]);
      if (!(a.qty > 0) || a.qty > item.quantity - (shipped.get(item.itemId) ?? 0)) return err(400, "You can't create a shipment with a quantity greater than the quantity ordered.");
    }
    for (const a of asked) { const item = o.items.find((i) => idOf(i.itemId) + 700_000 === a.order_item_id)!; shipped.set(item.itemId, (shipped.get(item.itemId) ?? 0) + a.qty); }
    SHIPPED.set(o, shipped);
    const id = shipmentSeq++;
    const tracks = (req.body?.tracks ?? []).map((tr: any) => ({ track_number: String(tr.track_number), title: String(tr.title ?? ''), carrier_code: String(tr.carrier_code ?? 'custom') }));
    SHIPMENTS.set(o, [...(SHIPMENTS.get(o) ?? []), { id, tracks }]);
    if (tracks[0]) o.tracking = { number: tracks[0].track_number, carrier: tracks[0].title };
    const all = o.items.every((i) => (shipped.get(i.itemId) ?? 0) >= i.quantity);
    // shipped AND invoiced = complete; a cash-on-delivery order is not invoiced yet, so it keeps its status
    if (all && isInvoiced(o)) seller.setOrderStatus(o.id, 'complete'); else { o.updatedAt = world.now(); }
    return simJson(200, String(id));
  });
  on('POST', '/orders/:id/cancel', (req) => {
    const seller = S(req);
    const o = orderById(seller, req.params.id!);
    if (!o) return NO_ORDER(req.params.id!);
    if (isInvoiced(o) || SHIPPED.has(o) || ['canceled', 'closed', 'complete'].includes(o.status)) return simJson(200, false);
    seller.setOrderStatus(o.id, 'canceled');
    return simJson(200, true);
  });
  on('POST', '/orders/:id/comments', (req) => {
    const o = orderById(S(req), req.params.id!);
    if (!o) return NO_ORDER(req.params.id!);
    COMMENTS.set(o, [...(COMMENTS.get(o) ?? []), String(req.body?.statusHistory?.comment ?? '')]);
    return simJson(200, true);
  });
  return t;
}

export const magentoSimulator = createMagentoSimulator();

export const magentoControl = {
  world: magentoWorld,
  transport: magentoSimulator,
  setBehavior: (sellerId: string, b: SimBehavior) => { magentoWorld.seller(sellerId).behavior = { ...b }; },
  calls: (sellerId: string) => magentoWorld.seller(sellerId).calls,
  /** a store without the MSI modules (stock goes through the single-stock API) */
  setMsi: (sellerId: string, enabled: boolean) => { if (enabled) MSI_OFF.delete(sellerId); else MSI_OFF.add(sellerId); },
  placeOrder: (sellerId: string, items: Array<{ sku: string; quantity: number }>, o: { cod?: boolean; status?: string } = {}) =>
    magentoWorld.seller(sellerId).placeOrder(items, { initialStatus: o.status ?? (o.cod ? 'pending' : 'processing'), idPrefix: 'MG', payment: o.cod ? { method: 'cod' } : { method: 'prepaid' } }),
  setOrderStatus: (sellerId: string, orderId: string, status: string) => magentoWorld.seller(sellerId).setOrderStatus(orderId, status),
  order: (sellerId: string, orderId: string) => magentoWorld.seller(sellerId).orders.get(orderId),
  listing: (sellerId: string, sku: string) => magentoWorld.seller(sellerId).products.get(sku),
  /** the shipments created for an order (with their tracking numbers) */
  shipments: (sellerId: string, orderId: string) => SHIPMENTS.get(magentoWorld.seller(sellerId).orders.get(orderId)!) ?? [],
  /** comments the connector added (the cancellation reason) */
  comments: (sellerId: string, orderId: string): string[] => COMMENTS.get(magentoWorld.seller(sellerId).orders.get(orderId)!) ?? [],
  /** the order in Magento's own JSON */
  orderJson: (sellerId: string, orderId: string): MgOrder => toOrder(magentoWorld.seller(sellerId).orders.get(orderId)!),
  reset: () => { magentoWorld.reset(); magentoWorld.publishDelayPolls = 0; MSI_OFF.clear(); },
};
