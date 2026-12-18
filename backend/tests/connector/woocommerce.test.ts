import { beforeEach, describe, expect, it } from 'vitest';
import { createWooCommerceConnector, isPrivateAddress, mapWooOrder, normalizeSiteUrl, toInternalWooStatus, wooControl } from '@oms/connector-woocommerce';
import { ConnectorError, enabledCapabilities, type ConnectorContext, type ListingInput } from '@oms/marketplace-core';

/**
 * WooCommerce connector against its in-process simulator, over the connector's REAL client (REST v3 paths, Basic auth, JSON shapes, errors).
 * It proves OUR code (auth, mapping, error classification, per-item results, SSRF guard), not WooCommerce's behaviour.
 */
const connector = createWooCommerceConnector();
const control = wooControl;
let seller: string;
let ctx: ConnectorContext;
let n = 0;

const site = (s: string) => `https://${s}.wc-sandbox.example`;
const creds = (s: string, kind: 'sandbox' | 'readonly' = 'sandbox') => ({ siteUrl: site(s), consumerKey: `ck_${kind}_${s}`, consumerSecret: `cs_${kind}_${s}` });
const input = (sku: string, o: Partial<ListingInput> = {}): ListingInput => ({ externalSku: sku, title: 'A comfortable cotton tee shirt', priceMinor: 49900, mrpMinor: 59900, currency: 'INR', quantity: 5, ...o });
const idOf = (t: string) => Number(/(\d+)$/.exec(t)?.[1] ?? 0);
/** the seeded catalogue in id order: the last two are the variations of the variable product */
const skus = () => [...control.world.seller(seller).products.values()].sort((a, b) => idOf(a.listingId) - idOf(b.listingId)).map((p) => p.sku);
/** the seeded catalogue (before the test creates anything): the last two are the variations of the variable product */
const seeded = () => skus().filter((s) => s.startsWith('WOO-'));
const simple = () => seeded().slice(0, -2);
const variations = () => seeded().slice(-2);
const stock = (sku: string) => control.listing(seller, sku)!.quantity;

beforeEach(async () => {
  control.reset();
  seller = `woo${++n}x`;
  const a = await connector.authenticate!({ credentials: creds(seller), mode: 'sandbox' });
  ctx = { vendorId: 'v1', marketplaceAccountId: 'a1', externalAccountId: a.externalAccountId, mode: 'sandbox', credentials: a.credentials };
});

describe('declaration', () => {
  it('is a beta connector, sandbox-ready and never claims live access it has not earned', () => {
    expect(connector).toMatchObject({ code: 'woocommerce', implementation: 'beta' });
    expect(connector.readiness).toMatchObject({ sandbox: true, live: false });
    expect(connector.readiness.notes.length).toBeGreaterThan(40);
    expect(connector.capabilities.auth).toMatchObject({ type: 'basic', refreshable: false, redirectFlow: false });
    expect(connector.refreshCredentials).toBeUndefined();
    expect(connector.buildAuthorizationUrl).toBeUndefined();
  });

  it('declares only what it implements, honestly (no categories, no review, one SKU per stock call)', () => {
    const have = new Set(enabledCapabilities(connector));
    for (const cap of ['orders.fetch', 'orders.webhook', 'orders.updateStatus', 'orders.cancel', 'inventory.push', 'pricing.push', 'listings.create', 'catalog.import']) expect(have.has(cap), cap).toBe(true);
    for (const cap of ['listings.categorySearch', 'returns.fetch', 'shipping.createShipment', 'inventory.batch']) expect(have.has(cap), cap).toBe(false);
    expect(typeof connector.verifyWebhook).toBe('function');
    expect(connector.searchCategories).toBeUndefined();
  });
});

describe('store address (SSRF guard)', () => {
  it('accepts a domain, a URL or a pasted admin URL and reduces it to the https site root', () => {
    expect(normalizeSiteUrl('MyStore.com')).toBe('https://mystore.com');
    expect(normalizeSiteUrl('https://mystore.com/')).toBe('https://mystore.com');
    expect(normalizeSiteUrl('https://shop.mystore.com/wp-admin/admin.php?page=wc-settings')).toBe('https://shop.mystore.com');
    expect(normalizeSiteUrl('https://mystore.com/wp-json/wc/v3/products')).toBe('https://mystore.com');
    expect(normalizeSiteUrl('https://mystore.com/shop/')).toBe('https://mystore.com/shop');
  });
  it('refuses plain http, IP addresses, local / internal hosts, ports and credentials in the address', () => {
    const bad = ['', 'http://mystore.com', 'ftp://mystore.com', '127.0.0.1', 'https://10.0.0.5', 'https://169.254.169.254/latest', 'https://[::1]/', 'localhost', 'https://mystore.local', 'https://intranet', 'https://db.internal',
      'https://mystore.com:8443', 'https://user:pass@mystore.com', 'a b.com', undefined, 42];
    for (const b of bad) expect(() => normalizeSiteUrl(b), String(b)).toThrow(ConnectorError);
  });
  it('classifies private, loopback, link-local and unique-local addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ['8.8.8.8', '172.32.0.1', '203.0.113.9', '2606:4700::1111']) expect(isPrivateAddress(ip), ip).toBe(false);
  });
});

describe('authentication', () => {
  it('authenticates a REST API key and returns the store as the account id; nothing to refresh', async () => {
    const a = await connector.authenticate!({ credentials: creds('alpha'), mode: 'sandbox' });
    expect(a.externalAccountId).toBe('alpha.wc-sandbox.example');
    expect(a.credentials).toEqual({ siteUrl: site('alpha'), consumerKey: 'ck_sandbox_alpha', consumerSecret: 'cs_sandbox_alpha' });
    expect(a.scopes).toEqual(['read_write']);
    expect(a).not.toHaveProperty('expiresAt');
  });
  it('rejects missing fields, keys that are not WooCommerce keys, and wrong keys, as auth errors', async () => {
    const attempt = (credentials: Record<string, unknown>) => connector.authenticate!({ credentials, mode: 'sandbox' });
    await expect(attempt({ siteUrl: site('a') })).rejects.toMatchObject({ kind: 'auth', code: 'invalid_credentials' });
    await expect(attempt({ ...creds('a'), consumerKey: 'abc' })).rejects.toMatchObject({ kind: 'auth', code: 'invalid_credentials' });
    await expect(attempt({ ...creds('a'), consumerSecret: 'cs_sandbox_other' })).rejects.toMatchObject({ kind: 'auth', code: 'invalid_credentials' });
    await expect(attempt({ ...creds('a'), siteUrl: 'http://a.wc-sandbox.example' })).rejects.toMatchObject({ kind: 'auth', code: 'invalid_site_url' });
  });
  it('verifies the connection and reads the account', async () => {
    expect(await connector.verifyConnection(ctx)).toMatchObject({ ok: true, message: expect.stringContaining('WooCommerce 9.4.0') });
    expect(await connector.getAccount!(ctx)).toMatchObject({ externalAccountId: `${seller}.wc-sandbox.example`, status: 'active' });
  });
});

describe('catalogue import', () => {
  it('pages through products and expands the variable product into one item per variation SKU', async () => {
    const all: string[] = [];
    let cursor: string | null = null;
    do { const p = await connector.importProducts!(ctx, { cursor, limit: 3 }); all.push(...p.items.map((i) => i.externalSku)); cursor = p.nextCursor; } while (cursor);
    expect(all.sort()).toEqual(seeded().sort());
  });
  it('maps price, MRP (regular price above the sale price), stock and status', async () => {
    const p = (await connector.importProducts!(ctx, { limit: 50 })).items.find((i) => i.externalSku === simple()[0])!;
    const src = control.listing(seller, simple()[0]!)!;
    expect(p).toMatchObject({ priceMinor: src.priceMinor, currency: 'INR', quantity: src.quantity, status: 'active', marketplaceStatus: 'publish' });
  });
});

describe('listings', () => {
  it('creates a product with a regular + sale price (MRP above the selling price) and its stock in ONE call', async () => {
    const r = await connector.createListing!(ctx, input('NEW-1'));
    expect(r).toMatchObject({ status: 'active', marketplaceStatus: 'publish', issues: [] });
    expect(control.listing(seller, 'NEW-1')).toMatchObject({ priceMinor: 49900, mrpMinor: 59900, quantity: 5 });
    expect((await connector.getListingStatus!(ctx, { externalSku: 'NEW-1', externalListingId: r.externalListingId })).status).toBe('active');
  });
  it('without an MRP the selling price is the regular price and no sale price is set', async () => {
    await connector.createListing!(ctx, input('NEW-2', { mrpMinor: undefined }));
    expect(control.listing(seller, 'NEW-2')).toMatchObject({ priceMinor: 49900, mrpMinor: undefined });
  });
  it('reports a duplicate SKU as a correction (a business answer), not an exception', async () => {
    await connector.createListing!(ctx, input('DUP'));
    const r = await connector.createListing!(ctx, input('DUP'));
    expect(r).toMatchObject({ status: 'correction_required', marketplaceStatus: 'rejected' });
    expect(r.issues[0]).toMatchObject({ attribute: 'sku', severity: 'error' });
  });
  it('updates a product, finds it by SKU, deactivates it (draft) and reports it inactive', async () => {
    const r = await connector.createListing!(ctx, input('UPD'));
    expect((await connector.updateListing!(ctx, { ...input('UPD', { title: 'New title', priceMinor: 45900, quantity: 9 }), externalListingId: r.externalListingId })).status).toBe('active');
    expect(control.listing(seller, 'UPD')).toMatchObject({ title: 'New title', priceMinor: 45900, quantity: 9 });
    expect(await connector.deactivateListing!(ctx, { externalSku: 'UPD' })).toEqual({ externalSku: 'UPD', ok: true });
    expect((await connector.getListingStatus!(ctx, { externalSku: 'UPD' })).status).toBe('inactive');
  });
  it('updates a VARIATION found only through its parent: price and stock, not its name', async () => {
    const sku = variations()[0]!;
    const before = control.listing(seller, sku)!.title;
    const r = await connector.updateListing!(ctx, { ...input(sku, { title: 'Ignored name', priceMinor: 12300, mrpMinor: undefined, quantity: 31 }), externalListingId: 'unknown' });
    expect(r.status).toBe('active');
    expect(control.listing(seller, sku)).toMatchObject({ priceMinor: 12300, quantity: 31, title: before });
  });
  it('previews the request without sending it', () => {
    expect(connector.previewListing!(input('P'))).toMatchObject({ endpoint: 'POST /wp-json/wc/v3/products', payload: { sku: 'P', regular_price: '599.00', sale_price: '499.00' } });
  });
});

describe('inventory + pricing', () => {
  it('pushes stock to a simple product AND a variation; an unknown SKU is a per-item failure', async () => {
    const [s, v] = [simple()[0]!, variations()[0]!];
    const r = await connector.pushInventory!(ctx, [{ externalSku: s, quantity: 41 }, { externalSku: v, quantity: 42 }, { externalSku: 'NOPE', quantity: 1 }]);
    expect(r.map((x) => x.ok)).toEqual([true, true, false]);
    expect(r[2]).toMatchObject({ errorCode: 'not_found' });
    expect([stock(s), stock(v)]).toEqual([41, 42]);
  });
  it('a negative quantity is rejected for that item only', async () => {
    const [a, b] = simple();
    const r = await connector.pushInventory!(ctx, [{ externalSku: a!, quantity: -1 }, { externalSku: b!, quantity: 7 }]);
    expect(r.map((x) => x.ok)).toEqual([false, true]);
    expect(stock(b!)).toBe(7);
  });
  it('a new price below the shown MRP becomes the sale price and keeps the MRP; at or above it replaces the regular price', async () => {
    const sku = simple()[0]!;
    const p = control.listing(seller, sku)!;
    p.mrpMinor = 99900; p.priceMinor = 79900;
    await connector.pushPrices!(ctx, [{ externalSku: sku, priceMinor: 59900, currency: 'INR' }]);
    expect(control.listing(seller, sku)).toMatchObject({ priceMinor: 59900, mrpMinor: 99900 });
    await connector.pushPrices!(ctx, [{ externalSku: sku, priceMinor: 120000, currency: 'INR' }]);
    expect(control.listing(seller, sku)).toMatchObject({ priceMinor: 120000, mrpMinor: undefined });
  });
  it('a read-only API key is a PERMANENT per-item failure (scope_missing), not an account-wide auth error', async () => {
    const ro = { ...ctx, credentials: creds(seller, 'readonly') };
    const r = await connector.pushInventory!(ro, [{ externalSku: simple()[0]!, quantity: 3 }]);
    expect(r[0]).toMatchObject({ ok: false, errorCode: 'scope_missing' });
    expect(await connector.verifyConnection(ro)).toMatchObject({ ok: true });
  });
});

describe('orders', () => {
  const place = (o: { cod?: boolean; status?: string } = {}) => control.placeOrder(seller, [{ sku: simple()[0]!, quantity: 2 }], o);

  it('fetches orders with Woo money mapped: unit price before tax, tax per line, WooCommerce\'s own total', async () => {
    const o = place();
    const page = await connector.fetchOrders!(ctx, { since: new Date(0) });
    const got = page.items.find((i) => i.externalOrderId === String(idOf(o.id)))!;
    expect(got).toMatchObject({ status: 'new', marketplaceStatus: 'processing', currency: 'INR', payment: { method: 'prepaid', status: 'paid' } });
    expect(got.items[0]).toMatchObject({ sku: simple()[0], quantity: 2 });
    expect(got.totalMinor).toBe(got.items.reduce((s, i) => s + i.unitPriceMinor * i.quantity - i.discountMinor + i.taxMinor, 0));
    expect(got.shippingAddress).toMatchObject({ country: expect.any(String) });
    expect(page.nextCursor).toBeNull();
  });
  it('COD orders carry the amount to collect; an order awaiting payment is not "prepaid"', async () => {
    const cod = place({ cod: true });
    const hold = place({ status: 'on-hold' });
    const [a, b] = await Promise.all([cod, hold].map((o) => connector.getOrder!(ctx, { externalOrderId: String(idOf(o.id)) })));
    expect(a!.payment).toMatchObject({ method: 'cod', codAmountMinor: a!.totalMinor });
    expect(b!.payment).toMatchObject({ method: 'unknown', status: 'pending' });
  });
  it('only returns orders changed since the given time, and an unknown order is null', async () => {
    place();
    expect((await connector.fetchOrders!(ctx, { since: new Date(Date.now() + 3_600_000) })).items).toHaveLength(0);
    expect(await connector.getOrder!(ctx, { externalOrderId: '999999999' })).toBeNull();
  });
  it('maps the WooCommerce status words', () => {
    const s = (status: string, completed: string | null = null) => toInternalWooStatus({ status, date_completed_gmt: completed });
    expect([s('pending'), s('on-hold'), s('processing'), s('completed'), s('cancelled'), s('failed'), s('refunded'), s('refunded', '2026-01-01T00:00:00')]).toEqual(['new', 'new', 'new', 'dispatched', 'cancelled', 'cancelled', 'cancelled', 'returned']);
  });
  it('ships an order: status completed, tracking in the order meta AND a note; shipping again is NOTHING_TO_FULFIL', async () => {
    const o = place();
    const id = String(idOf(o.id));
    const r = await connector.updateOrderStatus!(ctx, { externalOrderId: id, status: 'dispatched', tracking: { number: 'TRK123', carrier: 'Delhivery' } });
    expect(r).toMatchObject({ ok: true, marketplaceStatus: 'completed' });
    expect(control.order(seller, o.id)).toMatchObject({ status: 'completed', tracking: { number: 'TRK123', carrier: 'Delhivery' } });
    expect(control.notes(o.id)[0]).toContain('TRK123');
    const back = await connector.getOrder!(ctx, { externalOrderId: id });
    expect(back).toMatchObject({ status: 'dispatched' });
    expect((back!.raw as { tracking: unknown }).tracking).toEqual({ number: 'TRK123', carrier: 'Delhivery' });
    expect(await connector.updateOrderStatus!(ctx, { externalOrderId: id, status: 'dispatched' })).toMatchObject({ ok: false, errorCode: 'NOTHING_TO_FULFIL' });
  });
  it('refuses to ship an unpaid order and any status other than dispatched', async () => {
    const o = place({ status: 'on-hold' });
    expect(await connector.updateOrderStatus!(ctx, { externalOrderId: String(idOf(o.id)), status: 'dispatched' })).toMatchObject({ ok: false, errorCode: 'AWAITING_PAYMENT' });
    expect(await connector.updateOrderStatus!(ctx, { externalOrderId: String(idOf(o.id)), status: 'delivered' })).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_STATUS' });
    expect(connector.canRequestOrderStatus!('dispatched')).toBe(true);
    expect(connector.canRequestOrderStatus!('delivered')).toBe(false);
  });
  it('cancels an open order with the reason as a note; a completed one cannot be cancelled', async () => {
    const open = place();
    expect(await connector.cancelOrder!(ctx, { externalOrderId: String(idOf(open.id)), reason: 'Out of stock' })).toEqual({ ok: true });
    expect(control.order(seller, open.id)!.status).toBe('cancelled');
    expect(control.notes(open.id)[0]).toContain('Out of stock');
    const done = place({ status: 'completed' });
    expect(await connector.cancelOrder!(ctx, { externalOrderId: String(idOf(done.id)) })).toMatchObject({ ok: false, errorCode: 'NOT_CANCELLABLE' });
  });
  it('never imports a cart that is still in checkout', () => {
    const o = control.orderJson(seller, place().id);
    expect(connector.parseWebhook!({ headers: {}, body: { ...o, status: 'checkout-draft' } })).toBeNull();
  });
});

describe('webhooks', () => {
  const secret = 'whsec-test';
  it('verifies the base64 HMAC of the raw body and rejects a wrong secret, a tampered body and a missing signature', () => {
    const o = control.orderJson(seller, control.placeOrder(seller, [{ sku: simple()[0]!, quantity: 1 }]).id);
    const w = control.signedWebhook(secret, 'order.created', o);
    const raw = Buffer.from(w.rawBody);
    expect(connector.verifyWebhook!({ headers: w.headers, rawBody: raw, secret })).toBe(true);
    expect(connector.verifyWebhook!({ headers: w.headers, rawBody: raw, secret: 'other' })).toBe(false);
    expect(connector.verifyWebhook!({ headers: w.headers, rawBody: Buffer.from(`${w.rawBody} `), secret })).toBe(false);
    expect(connector.verifyWebhook!({ headers: {}, rawBody: raw, secret })).toBe(false);
  });
  it('parses an order webhook (created / updated / cancelled) with a key that is stable across redeliveries', () => {
    const placed = control.placeOrder(seller, [{ sku: simple()[0]!, quantity: 1 }]);
    const body = control.orderJson(seller, placed.id);
    const a = connector.parseWebhook!({ headers: { 'x-wc-webhook-topic': 'order.created', 'x-wc-webhook-delivery-id': 'd1' }, body })!;
    const b = connector.parseWebhook!({ headers: { 'x-wc-webhook-topic': 'order.created', 'x-wc-webhook-delivery-id': 'd2' }, body })!;
    expect(a).toMatchObject({ eventType: 'order.created', externalOrderId: String(idOf(placed.id)), order: { status: 'new' } });
    expect(a.idempotencyKey).toBe(b.idempotencyKey);
    expect(connector.parseWebhook!({ headers: { 'x-wc-webhook-topic': 'order.updated' }, body })!.eventType).toBe('order.updated');
    control.setOrderStatus(seller, placed.id, 'cancelled');
    expect(connector.parseWebhook!({ headers: {}, body: control.orderJson(seller, placed.id) })!.eventType).toBe('order.cancelled');
  });
  it('parses a product webhook as a listing status change, and ignores anything else', async () => {
    const p = (await connector.importProducts!(ctx, { limit: 1 })).items[0]!;
    const w = connector.parseWebhook!({ headers: { 'x-wc-webhook-topic': 'product.updated' }, body: p.raw })!;
    expect(w).toMatchObject({ eventType: 'listing.status_changed', listing: { externalSku: p.externalSku, status: 'active' } });
    expect(connector.parseWebhook!({ headers: {}, body: { webhook_id: 12 } })).toBeNull();
    expect(connector.parseWebhook!({ headers: {}, body: 'x' })).toBeNull();
  });
});

describe('failures', () => {
  it('a revoked key (401) is an AUTH error that switches the account off; throttling and outages are retryable', async () => {
    control.setBehavior(seller, { authFailNext: 1 });
    await expect(connector.verifyConnection(ctx)).rejects.toMatchObject({ kind: 'auth', code: 'invalid_credentials' });
    control.setBehavior(seller, { rateLimitNext: 1, retryAfterSec: 3 });
    const limited = await connector.verifyConnection(ctx).catch((e: ConnectorError) => e);
    expect(limited).toMatchObject({ kind: 'rate_limited', retryable: true });
    expect((limited as ConnectorError).opts.retryAfterMs).toBe(3000);
    control.setBehavior(seller, { failNext: 1, failStatus: 503 });
    await expect(connector.verifyConnection(ctx)).rejects.toMatchObject({ kind: 'transient' });
  });
  it('an outage during a batch aborts it (so the engine retries) instead of reporting items as failed', async () => {
    control.setBehavior(seller, { failNext: 1, failStatus: 502 });
    await expect(connector.pushInventory!(ctx, [{ externalSku: simple()[0]!, quantity: 1 }])).rejects.toBeInstanceOf(ConnectorError);
  });
});

it('mapOrder tolerates a bare order (no addresses, no tracking, no items)', () => {
  const bare = { id: 1, number: '1', status: 'processing', currency: 'INR', date_created_gmt: '2026-12-01T10:00:00', date_modified_gmt: '2026-12-01T10:00:00', total: '0.00', total_tax: '0.00', shipping_total: '0.00', discount_total: '0.00', prices_include_tax: false,
    payment_method: '', payment_method_title: '', billing: {}, shipping: {}, line_items: [], meta_data: [] };
  expect(mapWooOrder(bare)).toMatchObject({ externalOrderId: '1', status: 'new', totalMinor: 0, items: [] });
});
