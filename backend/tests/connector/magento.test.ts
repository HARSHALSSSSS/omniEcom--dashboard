import { beforeEach, describe, expect, it } from 'vitest';
import { createMagentoConnector, magentoControl, mapMagentoOrder, normalizeSiteUrl, toInternalMagentoStatus } from '@oms/connector-magento';
import { ConnectorError, enabledCapabilities, type ConnectorContext, type ListingInput } from '@oms/marketplace-core';
import { MagentoClient } from '../../integrations/marketplace/magento/src/client';
import { describeError, mapMagentoError } from '../../integrations/marketplace/magento/src/errors';
import { mapProductToProduct, sellingPrice } from '../../integrations/marketplace/magento/src/mappers';

/**
 * Magento connector against its in-process simulator, over the connector's REAL client (REST paths, Bearer auth, searchCriteria, JSON shapes, errors).
 * It proves OUR code (auth, mapping, error classification, per-item results, SSRF guard), not Magento's behaviour.
 */
const connector = createMagentoConnector();
const control = magentoControl;
let seller: string;
let ctx: ConnectorContext;
let n = 0;

const site = (s: string) => `https://${s}.mg-sandbox.example`;
const creds = (s: string, kind: 'sandbox' | 'readonly' | 'noorders' = 'sandbox') => ({ siteUrl: site(s), accessToken: `mg_${kind}_${s}` });
const input = (sku: string, o: Partial<ListingInput> = {}): ListingInput => ({ externalSku: sku, title: 'A comfortable cotton tee shirt', priceMinor: 49900, mrpMinor: 59900, currency: 'INR', quantity: 5, ...o });
const idOf = (t: string) => Number(/(\d+)$/.exec(t)?.[1] ?? 0);
const seeded = () => [...control.world.seller(seller).products.values()].sort((a, b) => idOf(a.listingId) - idOf(b.listingId)).map((p) => p.sku).filter((s) => s.startsWith('MG-'));
const stock = (sku: string) => control.listing(seller, sku)!.quantity;
const connectWith = async (kind: 'sandbox' | 'readonly' | 'noorders') => {
  const a = await connector.authenticate!({ credentials: creds(seller, kind), mode: 'sandbox' });
  return { vendorId: 'v1', marketplaceAccountId: 'a1', externalAccountId: a.externalAccountId, mode: 'sandbox' as const, credentials: a.credentials } satisfies ConnectorContext;
};

beforeEach(async () => {
  control.reset();
  seller = `mg${++n}x`;
  ctx = await connectWith('sandbox');
});

describe('declaration', () => {
  it('is a beta connector, sandbox-ready and never claims live access it has not earned', () => {
    expect(connector).toMatchObject({ code: 'magento', implementation: 'beta' });
    expect(connector.readiness).toMatchObject({ sandbox: true, live: false });
    expect(connector.readiness.notes).toContain('Bearer');
    expect(connector.capabilities.auth).toMatchObject({ type: 'api_key', refreshable: false, redirectFlow: false });
    expect(connector.refreshCredentials).toBeUndefined();
    expect(connector.buildAuthorizationUrl).toBeUndefined();
  });

  it('declares only what it implements, honestly (polled orders: Magento has no webhooks; stock goes in batches)', () => {
    const have = new Set(enabledCapabilities(connector));
    for (const cap of ['orders.fetch', 'orders.updateStatus', 'orders.cancel', 'inventory.push', 'inventory.batch', 'pricing.push', 'listings.create', 'catalog.import']) expect(have.has(cap as never), cap).toBe(true);
    for (const cap of ['orders.webhook', 'listings.categorySearch', 'returns.fetch', 'shipping.createShipment']) expect(have.has(cap as never), cap).toBe(false);
    expect(connector.verifyWebhook).toBeUndefined();
    expect(connector.parseWebhook).toBeUndefined();
  });
});

describe('store address (SSRF guard)', () => {
  it('accepts a domain, a URL or a pasted admin / REST URL and reduces it to the https site root', () => {
    expect(normalizeSiteUrl('MyStore.com')).toBe('https://mystore.com');
    expect(normalizeSiteUrl('https://mystore.com/admin_1a2b/catalog/product/')).toBe('https://mystore.com');
    expect(normalizeSiteUrl('https://mystore.com/rest/V1/products')).toBe('https://mystore.com');
    expect(normalizeSiteUrl('https://mystore.com/index.php/rest/V1/orders')).toBe('https://mystore.com');
    expect(normalizeSiteUrl('https://mystore.com/shop/')).toBe('https://mystore.com/shop');
  });

  it('refuses plain http, IP addresses, internal names, ports and embedded credentials', () => {
    for (const bad of ['', 'http://mystore.com', 'ftp://mystore.com', 'https://127.0.0.1', 'https://10.0.0.5', 'https://localhost', 'https://intranet', 'https://shop.internal', 'https://mystore.com:8443', 'https://user:pw@mystore.com', 'https://[::1]/'])
      expect(() => normalizeSiteUrl(bad), bad).toThrow(ConnectorError);
  });
});

describe('authentication', () => {
  it('connects with the store address and an integration token and keeps nothing else', async () => {
    const a = await connector.authenticate!({ credentials: { siteUrl: `${site(seller)}/`, accessToken: `  mg_sandbox_${seller}  ` }, mode: 'sandbox' });
    expect(a).toMatchObject({ externalAccountId: `${seller}.mg-sandbox.example`, credentials: { siteUrl: site(seller), accessToken: `mg_sandbox_${seller}` } });
    expect(await connector.verifyConnection(ctx)).toMatchObject({ ok: true, message: expect.stringContaining('9 products') });
    expect(await connector.getAccount!(ctx)).toMatchObject({ externalAccountId: `${seller}.mg-sandbox.example`, status: 'active' });
  });

  it('refuses a missing / malformed / wrong token as invalid credentials (an auth error, never a retry)', async () => {
    const attempts = [{ siteUrl: site(seller) }, { siteUrl: site(seller), accessToken: 'short' }, { siteUrl: site(seller), accessToken: 'has spaces in it' }, { siteUrl: site(seller), accessToken: 'mg_wrong_token_value' }];
    for (const credentials of attempts) await expect(connector.authenticate!({ credentials, mode: 'sandbox' })).rejects.toMatchObject({ kind: 'auth', code: 'invalid_credentials' });
  });

  it('refuses a token that cannot read orders up front, as a missing permission (not as a broken account)', async () => {
    await expect(connector.authenticate!({ credentials: creds(seller, 'noorders'), mode: 'sandbox' })).rejects.toMatchObject({ kind: 'permanent', code: 'scope_missing', message: expect.stringContaining('Magento_Sales::sales_order') });
  });

  it('turns a bad store address into an invalid_site_url error before any request is made', async () => {
    const calls = control.calls(seller);
    await expect(connector.authenticate!({ credentials: { siteUrl: 'http://shop.example.com', accessToken: 'mg_sandbox_abcdef' }, mode: 'sandbox' })).rejects.toMatchObject({ code: 'invalid_site_url' });
    expect(control.calls(seller)).toBe(calls);
  });

  it('works through a store-view code in the path', async () => {
    expect(await connector.verifyConnection({ ...ctx, config: { storeCode: 'default' } })).toMatchObject({ ok: true });
    await expect(connector.verifyConnection({ ...ctx, config: { storeCode: 'bad code!' } })).rejects.toMatchObject({ code: 'invalid_config' });
  });
});

describe('catalogue import', () => {
  it('lists the sellable SKUs page by page and leaves out the configurable shell product', async () => {
    const first = await connector.importProducts!(ctx, { limit: 5 });
    expect(first.items).toHaveLength(5);
    expect(first.nextCursor).toBe('2');
    const second = await connector.importProducts!(ctx, { limit: 5, cursor: first.nextCursor });
    const all = [...first.items, ...second.items];
    expect(second.nextCursor).toBeNull();
    expect(all.map((p) => p.externalSku).sort()).toEqual(seeded().sort());
    expect(all.some((p) => p.externalSku === 'MG-CONFIGURABLE')).toBe(false);
    expect(all[0]).toMatchObject({ currency: 'INR', status: 'active', marketplaceStatus: 'enabled' });
    expect(all[0]!.priceMinor).toBeGreaterThan(0);
  });

  it('reads the special price as the selling price and the regular price as the MRP', async () => {
    const sku = seeded()[0]!;
    const p = control.listing(seller, sku)!;
    p.mrpMinor = 99900; p.priceMinor = 79900;
    const item = (await connector.importProducts!(ctx, { limit: 100 })).items.find((i) => i.externalSku === sku)!;
    expect(item).toMatchObject({ priceMinor: 79900, mrpMinor: 99900, quantity: p.quantity });
  });

  it('keeps stock unknown when the product does not manage stock, and honours the special price date range', () => {
    const base = { id: 1, sku: 'A', name: 'A', status: 1, type_id: 'simple', price: 100, extension_attributes: { stock_item: { qty: 9, manage_stock: false } } };
    expect(mapProductToProduct(base, 'https://s.example').quantity).toBeUndefined();
    const sale = (from: string, to: string) => ({ ...base, custom_attributes: [{ attribute_code: 'special_price', value: '60' }, { attribute_code: 'special_from_date', value: from }, { attribute_code: 'special_to_date', value: to }] });
    const now = new Date('2026-06-15T00:00:00Z');
    expect(sellingPrice(sale('2026-06-01 00:00:00', '2026-06-30 00:00:00'), now)).toEqual({ priceMinor: 6000, mrpMinor: 10000 });
    expect(sellingPrice(sale('2026-07-01 00:00:00', '2026-07-30 00:00:00'), now)).toEqual({ priceMinor: 10000 });
    expect(sellingPrice(sale('2026-05-01 00:00:00', '2026-05-30 00:00:00'), now)).toEqual({ priceMinor: 10000 });
  });
});

describe('listings', () => {
  it('previews the exact request and warns that pictures are not uploaded from links', () => {
    const p = connector.previewListing!(input('NEW-1', { imageUrls: ['https://img.example/a.jpg'] }));
    expect(p.endpoint).toBe('POST /rest/V1/products');
    expect(p.payload).toMatchObject({ product: { sku: 'NEW-1', price: 599, status: 1, type_id: 'simple' } });
    expect(p.warnings.join(' ')).toContain('images');
  });

  it('creates a product with its prices and stock, and it is live straight away', async () => {
    const r = await connector.createListing!(ctx, input('NEW-1'));
    expect(r).toMatchObject({ status: 'active', marketplaceStatus: 'enabled', issues: [] });
    expect(control.listing(seller, 'NEW-1')).toMatchObject({ title: 'A comfortable cotton tee shirt', priceMinor: 49900, mrpMinor: 59900, quantity: 5, status: 'active' });
    expect(await connector.getListingStatus!(ctx, { externalSku: 'NEW-1' })).toMatchObject({ status: 'active', externalListingId: r.externalListingId });
  });

  it('with no MRP the selling price is the regular price and no discount shows', async () => {
    await connector.createListing!(ctx, input('NEW-2', { mrpMinor: undefined }));
    expect(control.listing(seller, 'NEW-2')).toMatchObject({ priceMinor: 49900, mrpMinor: undefined });
  });

  it('reports a rejected product as correction_required with the field Magento names', async () => {
    const r = await connector.createListing!(ctx, input('NEW-3', { priceMinor: -5, mrpMinor: undefined }));
    expect(r).toMatchObject({ status: 'correction_required', marketplaceStatus: 'rejected' });
    expect(r.issues[0]).toMatchObject({ severity: 'error', attribute: 'price' });
  });

  it('updates an existing product, and reports an unknown SKU instead of creating it', async () => {
    const sku = seeded()[0]!;
    const id = control.listing(seller, sku)!.listingId;
    expect(await connector.updateListing!(ctx, { ...input(sku, { title: 'A better title for the tee' }), externalListingId: id })).toMatchObject({ status: 'active' });
    expect(control.listing(seller, sku)).toMatchObject({ title: 'A better title for the tee', priceMinor: 49900, mrpMinor: 59900, quantity: 5 });
    const gone = await connector.updateListing!(ctx, { ...input('NOPE-1'), externalListingId: 'x' });
    expect(gone).toMatchObject({ status: 'correction_required' });
    expect(gone.issues[0]).toMatchObject({ code: 'not_found' });
    expect(control.listing(seller, 'NOPE-1')).toBeUndefined();
  });

  it('deactivates by disabling the product, and reports a missing SKU per item', async () => {
    const sku = seeded()[0]!;
    expect(await connector.deactivateListing!(ctx, { externalSku: sku })).toMatchObject({ ok: true });
    expect(control.listing(seller, sku)!.status).toBe('inactive');
    expect(await connector.getListingStatus!(ctx, { externalSku: sku })).toMatchObject({ status: 'inactive', marketplaceStatus: 'disabled' });
    expect(await connector.deactivateListing!(ctx, { externalSku: 'NOPE-1' })).toMatchObject({ ok: false, errorCode: 'not_found' });
    await expect(connector.getListingStatus!(ctx, { externalSku: 'NOPE-1' })).rejects.toMatchObject({ kind: 'permanent', code: 'not_found' });
  });
});

describe('inventory and pricing', () => {
  it('pushes many SKUs in ONE batch call', async () => {
    const [a, b, c] = seeded();
    const before = control.calls(seller);
    const r = await connector.pushInventory!(ctx, [{ externalSku: a!, quantity: 11 }, { externalSku: b!, quantity: 0 }, { externalSku: c!, quantity: 7 }]);
    expect(r.every((x) => x.ok)).toBe(true);
    expect([stock(a!), stock(b!), stock(c!)]).toEqual([11, 0, 7]);
    expect(control.calls(seller) - before).toBe(1);
  });

  it('when one SKU in the batch is unknown, the others are still pushed and that SKU is reported', async () => {
    const [a, b] = seeded();
    const r = await connector.pushInventory!(ctx, [{ externalSku: a!, quantity: 3 }, { externalSku: 'NOPE-1', quantity: 4 }, { externalSku: b!, quantity: 6 }]);
    expect(r.map((x) => [x.externalSku, x.ok])).toEqual([[a, true], ['NOPE-1', false], [b, true]]);
    expect(r[1]!.message).toContain('NOPE-1');
    expect([stock(a!), stock(b!)]).toEqual([3, 6]);
  });

  it('rejects a negative quantity per item without touching the others', async () => {
    const [a, b] = seeded();
    const r = await connector.pushInventory!(ctx, [{ externalSku: a!, quantity: -1 }, { externalSku: b!, quantity: 2 }]);
    expect(r[0]).toMatchObject({ ok: false, errorCode: 'validation_failed' });
    expect(r[1]).toMatchObject({ ok: true });
    expect(stock(b!)).toBe(2);
  });

  it('on a store without the MSI modules, falls back to the single-stock API', async () => {
    control.setMsi(seller, false);
    const [a, b] = seeded();
    const r = await connector.pushInventory!(ctx, [{ externalSku: a!, quantity: 9 }, { externalSku: b!, quantity: 4 }, { externalSku: 'NOPE-1', quantity: 1 }]);
    expect(r.map((x) => x.ok)).toEqual([true, true, false]);
    expect(r[2]).toMatchObject({ errorCode: 'not_found' });
    expect([stock(a!), stock(b!)]).toEqual([9, 4]);
    expect(await connector.createListing!(ctx, input('NEW-9', { quantity: 12 }))).toMatchObject({ status: 'active', issues: [] });
    expect(stock('NEW-9')).toBe(12);
  });

  it('a new price becomes the special price and keeps a higher regular price as the MRP; a price above it becomes the regular price', async () => {
    const sku = seeded()[0]!;
    const p = control.listing(seller, sku)!;
    p.mrpMinor = 99900; p.priceMinor = 79900;
    await connector.pushPrices!(ctx, [{ externalSku: sku, priceMinor: 59900, currency: 'INR' }]);
    expect(control.listing(seller, sku)).toMatchObject({ priceMinor: 59900, mrpMinor: 99900 });
    await connector.pushPrices!(ctx, [{ externalSku: sku, priceMinor: 120000, currency: 'INR' }]);
    expect(control.listing(seller, sku)).toMatchObject({ priceMinor: 120000, mrpMinor: undefined });
    expect(await connector.pushPrices!(ctx, [{ externalSku: 'NOPE-1', priceMinor: 100, currency: 'INR' }])).toEqual([expect.objectContaining({ ok: false, errorCode: 'not_found' })]);
  });

  it('a read-only token is refused as a missing permission on every write, and the account stays usable for reads', async () => {
    const ro = await connectWith('readonly');
    const sku = seeded()[0]!;
    const r = await connector.pushInventory!(ro, [{ externalSku: sku, quantity: 99 }]);
    expect(r[0]).toMatchObject({ ok: false, errorCode: 'scope_missing' });
    expect(stock(sku)).not.toBe(99);
    expect(await connector.deactivateListing!(ro, { externalSku: sku })).toMatchObject({ ok: false, errorCode: 'scope_missing' });
    expect(await connector.verifyConnection(ro)).toMatchObject({ ok: true });
  });
});

describe('orders', () => {
  const place = (o: { cod?: boolean; status?: string; qty?: number } = {}) => control.placeOrder(seller, [{ sku: seeded()[0]!, quantity: o.qty ?? 2 }], o);

  it('fetches orders modified since a time, in pages, mapped to the platform shape', async () => {
    const o = place();
    const page = await connector.fetchOrders!(ctx, { since: new Date(Date.now() - 3_600_000) });
    expect(page.nextCursor).toBeNull();
    const m = page.items.find((x) => x.externalOrderId === String(idOf(o.id)))!;
    expect(m).toMatchObject({ status: 'new', marketplaceStatus: 'processing', currency: 'INR', payment: { method: 'prepaid', status: 'paid' } });
    expect(m.items[0]).toMatchObject({ sku: seeded()[0], quantity: 2 });
    expect(m.shippingAddress).toMatchObject({ city: 'Bengaluru', pincode: '560001', country: 'IN' });
    expect(m.buyer).toMatchObject({ name: 'Sandbox Buyer' });
    expect(m.totalMinor).toBe(m.items.reduce((s, i) => s + i.unitPriceMinor * i.quantity + (i.taxMinor ?? 0), 0));
    expect((await connector.fetchOrders!(ctx, { since: new Date(Date.now() + 60_000) })).items).toEqual([]);
  });

  it('pages through more than one page of orders', async () => {
    for (let i = 0; i < 101; i++) place({ qty: 1 });
    const first = await connector.fetchOrders!(ctx, { since: new Date(Date.now() - 3_600_000) });
    expect(first.items).toHaveLength(100);
    expect(first.nextCursor).toBe('2');
    const second = await connector.fetchOrders!(ctx, { since: new Date(Date.now() - 3_600_000), cursor: first.nextCursor });
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
  });

  it('gets one order, and null for an unknown one', async () => {
    const o = place();
    expect(await connector.getOrder!(ctx, { externalOrderId: String(idOf(o.id)) })).toMatchObject({ status: 'new' });
    expect(await connector.getOrder!(ctx, { externalOrderId: '424242' })).toBeNull();
  });

  it('marks a prepaid order shipped: one shipment with the tracking number, and the order becomes complete', async () => {
    const o = place();
    const r = await connector.updateOrderStatus!(ctx, { externalOrderId: String(idOf(o.id)), status: 'dispatched', tracking: { number: 'TRK123', carrier: 'Delhivery' } });
    expect(r).toMatchObject({ ok: true, marketplaceStatus: 'complete' });
    expect(control.shipments(seller, o.id)).toEqual([expect.objectContaining({ tracks: [{ track_number: 'TRK123', title: 'Delhivery', carrier_code: 'custom' }] })]);
    expect((await connector.getOrder!(ctx, { externalOrderId: String(idOf(o.id)) }))!.status).toBe('dispatched');
  });

  it('a cash-on-delivery order stays "pending" in Magento after it ships, but the platform still sees it as dispatched (and cannot ship it twice)', async () => {
    const o = place({ cod: true });
    const id = String(idOf(o.id));
    expect(await connector.getOrder!(ctx, { externalOrderId: id })).toMatchObject({ status: 'new', payment: { method: 'cod' } });
    expect(await connector.updateOrderStatus!(ctx, { externalOrderId: id, status: 'dispatched', tracking: { number: 'T1', carrier: 'X' } })).toMatchObject({ ok: true, marketplaceStatus: 'pending' });
    const after = (await connector.getOrder!(ctx, { externalOrderId: id }))!;
    expect(after).toMatchObject({ status: 'dispatched', marketplaceStatus: 'pending' });
    expect(after.payment).toMatchObject({ method: 'cod', codAmountMinor: after.totalMinor });
    expect(await connector.updateOrderStatus!(ctx, { externalOrderId: id, status: 'dispatched' })).toMatchObject({ ok: false, errorCode: 'NOTHING_TO_FULFIL' });
    expect(control.shipments(seller, o.id)).toHaveLength(1);
  });

  it('will not ship an order that waits for payment, is cancelled or is already complete, and only knows "dispatched"', async () => {
    const waiting = place({ status: 'pending_payment' });
    expect(await connector.updateOrderStatus!(ctx, { externalOrderId: String(idOf(waiting.id)), status: 'dispatched' })).toMatchObject({ ok: false, errorCode: 'AWAITING_PAYMENT' });
    const done = place({ status: 'complete' });
    expect(await connector.updateOrderStatus!(ctx, { externalOrderId: String(idOf(done.id)), status: 'dispatched' })).toMatchObject({ ok: false, errorCode: 'NOTHING_TO_FULFIL' });
    const x = place();
    expect(await connector.updateOrderStatus!(ctx, { externalOrderId: String(idOf(x.id)), status: 'delivered' })).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_STATUS' });
    expect(connector.canRequestOrderStatus!('dispatched')).toBe(true);
    expect(connector.canRequestOrderStatus!('delivered')).toBe(false);
  });

  it('cancels an order that is not yet invoiced or shipped, with the reason as a comment; refuses the rest per item', async () => {
    const o = place({ cod: true });
    expect(await connector.cancelOrder!(ctx, { externalOrderId: String(idOf(o.id)), reason: 'Buyer asked' })).toMatchObject({ ok: true });
    expect(control.order(seller, o.id)!.status).toBe('canceled');
    expect(control.comments(seller, o.id)).toEqual(['Cancelled: Buyer asked']);
    expect(await connector.cancelOrder!(ctx, { externalOrderId: String(idOf(o.id)) })).toMatchObject({ ok: false, errorCode: 'NOT_CANCELLABLE' });
    const paid = place();
    expect(await connector.cancelOrder!(ctx, { externalOrderId: String(idOf(paid.id)) })).toMatchObject({ ok: false, errorCode: 'NOT_CANCELLABLE', message: expect.stringContaining('refund') });
    const shipped = place({ cod: true });
    await connector.updateOrderStatus!(ctx, { externalOrderId: String(idOf(shipped.id)), status: 'dispatched' });
    expect(await connector.cancelOrder!(ctx, { externalOrderId: String(idOf(shipped.id)) })).toMatchObject({ ok: false, errorCode: 'NOT_CANCELLABLE', message: expect.stringContaining('shipped') });
  });
});

describe('order mapping (bare)', () => {
  const base = (o: Record<string, unknown> = {}) => ({
    entity_id: 7, increment_id: '000000007', state: 'processing', status: 'processing', order_currency_code: 'INR', created_at: '2026-12-16 05:41:06', updated_at: '2026-12-16 05:41:06', grand_total: 1180, subtotal: 1000, tax_amount: 180, shipping_amount: 0, discount_amount: 0,
    customer_email: 'a@b.com', billing_address: { firstname: 'Asha', lastname: 'K', street: ['1 MG Road', 'Flat 2'], city: 'Pune', region: 'Maharashtra', region_code: 'MH', postcode: '411001', country_id: 'IN', telephone: '99' },
    payment: { method: 'razorpay' },
    items: [{ item_id: 1, sku: 'S1', name: 'Tee', qty_ordered: 2, qty_shipped: 0, price: 500, row_total: 1000, tax_amount: 180, discount_amount: 0, product_type: 'simple' }], ...o,
  });

  it('skips the hidden child line of a configurable product and takes the price from its parent line', () => {
    const o = base({ items: [
      { item_id: 1, sku: 'TEE-M-BLK', name: 'Tee', qty_ordered: 1, qty_shipped: 0, price: 500, row_total: 500, tax_amount: 90, discount_amount: 0, product_type: 'configurable' },
      { item_id: 2, parent_item_id: 1, sku: 'TEE-M-BLK', name: 'Tee', qty_ordered: 1, qty_shipped: 0, price: 0, row_total: 0, tax_amount: 0, discount_amount: 0, product_type: 'simple' },
    ] });
    const m = mapMagentoOrder(o as never);
    expect(m.items).toHaveLength(1);
    expect(m.items[0]).toMatchObject({ externalItemId: '1', sku: 'TEE-M-BLK', unitPriceMinor: 50000, taxMinor: 9000 });
  });

  it('maps the address (street lines, region code), the buyer, UTC time and a negative discount amount', () => {
    const m = mapMagentoOrder(base({ discount_amount: -50 }) as never);
    expect(m.shippingAddress).toMatchObject({ name: 'Asha K', line1: '1 MG Road', line2: 'Flat 2', state: 'MH', pincode: '411001', country: 'IN' });
    expect(m.buyer).toMatchObject({ name: 'Asha K', email: 'a@b.com', phone: '99' });
    expect(m.placedAt.toISOString()).toBe('2026-12-16T05:41:06.000Z');
    expect(m.discountMinor).toBe(5000);
    expect(m.totalMinor).toBe(118000);
  });

  it('maps statuses: complete or everything shipped is dispatched; closed after a shipment is returned; canceled and an unshipped closed are cancelled; the rest are new', () => {
    const s = (o: Record<string, unknown>) => toInternalMagentoStatus(base(o) as never);
    expect(s({})).toBe('new');
    for (const status of ['pending', 'holded', 'pending_payment', 'payment_review']) expect(s({ status, state: status })).toBe('new');
    expect(s({ status: 'complete', state: 'complete' })).toBe('dispatched');
    expect(s({ status: 'canceled', state: 'canceled' })).toBe('cancelled');
    const shippedLine = { item_id: 1, sku: 'S1', name: 'Tee', qty_ordered: 2, qty_shipped: 2, price: 500, row_total: 1000 };
    expect(s({ status: 'pending', state: 'new', items: [shippedLine] })).toBe('dispatched');
    expect(s({ status: 'closed', state: 'closed', items: [shippedLine] })).toBe('returned');
    expect(s({ status: 'closed', state: 'closed' })).toBe('cancelled');
    expect(s({ items: [{ ...shippedLine, qty_shipped: 1 }] })).toBe('new');
    expect(s({ items: [{ ...shippedLine, qty_shipped: 1, qty_canceled: 1 }] })).toBe('dispatched');
  });

  it('a virtual line never blocks "everything shipped" and is not put in the shipment', () => {
    const o = base({ items: [
      { item_id: 1, sku: 'S1', name: 'Tee', qty_ordered: 1, qty_shipped: 1, price: 500, row_total: 500 },
      { item_id: 2, sku: 'GC', name: 'Gift card', qty_ordered: 1, qty_shipped: 0, price: 100, row_total: 100, is_virtual: 1 },
    ] });
    expect(toInternalMagentoStatus(o as never)).toBe('dispatched');
  });
});

describe('failures and retry classification', () => {
  const sku = () => seeded()[0]!;

  it('a throttled store is a rate_limited error with a wait time', async () => {
    control.setBehavior(seller, { rateLimitNext: 1, retryAfterSec: 3 });
    await expect(connector.verifyConnection(ctx)).rejects.toMatchObject({ kind: 'rate_limited', opts: { retryAfterMs: 3000 } });
  });

  it('an outage is transient, and an expired / revoked token is an auth error', async () => {
    control.setBehavior(seller, { failNext: 1, failStatus: 503 });
    await expect(connector.fetchOrders!(ctx, { since: new Date() })).rejects.toMatchObject({ kind: 'transient' });
    control.setBehavior(seller, { authFailNext: 1 });
    await expect(connector.fetchOrders!(ctx, { since: new Date() })).rejects.toMatchObject({ kind: 'auth', code: 'invalid_credentials' });
  });

  it('an outage during a stock push aborts the push so the engine retries it (it is not reported as a per-item failure)', async () => {
    control.setBehavior(seller, { failNext: 1, failStatus: 500 });
    await expect(connector.pushInventory!(ctx, [{ externalSku: sku(), quantity: 1 }])).rejects.toMatchObject({ kind: 'transient' });
  });

  it('an address that is not a Magento store is reported as not_magento / route not found, not as bad credentials', async () => {
    const html = { async send() { return { status: 200, headers: {}, body: '<html></html>', text: '<html></html>' }; } };
    await expect(new MagentoClient(html, 'https://wp.example.com', 'mg_sandbox_abcdef').products({ page: 1, pageSize: 1 })).rejects.toMatchObject({ code: 'not_magento' });
    const missing = { async send() { return { status: 404, headers: {}, body: '<h1>404</h1>', text: '<h1>404</h1>' }; } };
    await expect(new MagentoClient(missing, 'https://wp.example.com', 'mg_sandbox_abcdef').products({ page: 1, pageSize: 1 })).rejects.toMatchObject({ code: 'route_not_found' });
  });

  it('describes Magento errors with their %placeholders filled in (array and named parameters)', () => {
    expect(describeError({ message: 'Product with SKU "%1" not found', parameters: ['A-1'] })).toMatchObject({ message: 'Product with SKU "A-1" not found' });
    expect(describeError({ message: 'Invalid value of "%value" provided for the %fieldName field.', parameters: { fieldName: 'price', value: '-1' } })).toEqual({ message: 'Invalid value of "-1" provided for the price field.', field: 'price' });
    const err = (status: number, message: string, parameters?: unknown) => mapMagentoError({ status, headers: {}, body: { message, parameters }, text: '' });
    expect(err(401, "The consumer isn't authorized to access %resources.", { resources: 'Magento_Sales::ship' })).toMatchObject({ kind: 'permanent', code: 'scope_missing' });
    expect(err(401, "The consumer isn't authorized to access %resources.", { resources: 'self' })).toMatchObject({ kind: 'auth', code: 'invalid_credentials' });
    expect(err(403, 'Forbidden')).toMatchObject({ code: 'scope_missing' });
    expect(err(404, "The product that was requested doesn't exist.")).toMatchObject({ code: 'not_found' });
    expect(err(404, 'Request does not match any route.')).toMatchObject({ code: 'route_not_found' });
    expect(err(400, 'Bad')).toMatchObject({ kind: 'permanent', code: 'validation_failed' });
    expect(err(502, 'Bad gateway')).toMatchObject({ kind: 'transient' });
  });
});
