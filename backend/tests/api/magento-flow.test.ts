import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp, clientFor, type Actor, type TestApp } from '@oms/testing';
import { magentoControl } from '@oms/connectors';

/**
 * A Magento store through the whole platform, over the real HTTP stack and the real sync engine (jobs pumped through the real handlers), against
 * the Magento sandbox: connect with a token -> import the catalogue -> publish a listing -> a Magento order is synced -> ship it with tracking ->
 * stock changes are pushed. It proves the platform wiring of the connector, not Magento's behaviour.
 */
let t: TestApp;
let c: ReturnType<typeof clientFor>;
let admin: Actor;
let wh: { id: string };
let id: string;
let accountId: string;
let n = 0;

const HUB = '/api/v1/marketplace-hub';
const jobs = async () => (await c.get(`${HUB}/accounts/${accountId}/sync-status`, admin)).body.data.latest as Array<{ type: string; status: string; lastError?: string }>;

beforeAll(async () => {
  t = await buildTestApp({ database: true, config: { SYNC_MAX_ATTEMPTS: '1' } });
  c = clientFor(t);
});
afterAll(() => t.close());
beforeEach(async () => {
  magentoControl.reset();
  admin = await c.registerVendor({ businessName: 'Magento Co' });
  wh = await c.makeWarehouse(admin);
  id = `mgflow${++n}x`;
  const r = await c.post(`${HUB}/connect`, { marketplace: 'magento', displayName: 'My Magento', credentials: { siteUrl: `https://${id}.mg-sandbox.example`, accessToken: `mg_sandbox_${id}` }, syncOptions: { runFirstSync: false } }, admin);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  accountId = r.body.data.account.id;
});

const publish = async (priceMinor = 79900, mrpMinor = 99900) => {
  const v = await c.makeVariant(admin);
  await c.stock(admin, v.variantId, wh.id, 25);
  const l = await c.post('/api/v1/listings', { marketplaceAccountId: accountId, variantId: v.variantId, externalSku: v.sku, priceMinor, mrpMinor }, admin);
  expect(l.status, JSON.stringify(l.body)).toBe(201);
  const lid = l.body.data.id as string;
  expect((await c.post(`/api/v1/listings/${lid}/validate`, {}, admin)).status).toBe(200);
  expect((await c.post(`/api/v1/listings/${lid}/approve`, {}, admin)).status).toBe(200);
  expect((await c.post(`/api/v1/listings/${lid}/publish`, {}, admin)).status).toBe(202);
  await t.pump();
  return { v, lid };
};

describe('Magento through the platform', () => {
  it('imports the store catalogue (without the configurable shell product)', async () => {
    expect((await c.post(`/api/v1/marketplace-accounts/${accountId}/import-products`, {}, admin)).status).toBe(202);
    await t.pump();
    expect((await jobs()).every((j) => j.status === 'succeeded'), JSON.stringify(await jobs())).toBe(true);
  });

  it('publishes a listing: the product appears in Magento with its price and MRP, and the stock follows with the inventory sync', async () => {
    const { v, lid } = await publish();
    expect(magentoControl.listing(id, v.sku)).toMatchObject({ priceMinor: 79900, mrpMinor: 99900, status: 'active' });
    expect((await c.post(`/api/v1/marketplace-accounts/${accountId}/inventory-sync`, {}, admin)).status).toBe(202);
    await t.pump();
    expect(magentoControl.listing(id, v.sku)!.quantity).toBe(25);
    expect((await jobs()).find((j) => j.type === 'listing_publish')).toMatchObject({ status: 'succeeded' });
    expect((await c.get(`/api/v1/listings/${lid}`, admin)).body.data).toMatchObject({ marketplace: 'magento' });
  });

  it('syncs a Magento order, ships it with tracking, and the shipment is created in Magento', async () => {
    const { v } = await publish();
    const o = magentoControl.placeOrder(id, [{ sku: v.sku, quantity: 2 }], { cod: true });
    expect((await c.post(`/api/v1/marketplace-accounts/${accountId}/sync-orders`, {}, admin)).status).toBe(202);
    await t.pump();
    const list = (await c.get('/api/v1/orders?limit=20', admin)).body.data;
    const order = (list.items ?? list).find((x: any) => x.externalOrderId === String(Number(/(\d+)$/.exec(o.id)![1])));
    expect(order, JSON.stringify(list).slice(0, 300)).toMatchObject({ marketplace: 'magento', status: 'new' });

    let cur = (await c.get(`/api/v1/orders/${order.id}`, admin)).body.data;
    for (const s of ['confirmed', 'picking', 'packed', 'ready_to_dispatch']) {
      const r = await c.post(`/api/v1/orders/${order.id}/transition`, { status: s, version: cur.version }, admin);
      expect(r.status, `${s}: ${JSON.stringify(r.body)}`).toBe(200);
      cur = (await c.get(`/api/v1/orders/${order.id}`, admin)).body.data;
    }
    const d = await c.post(`/api/v1/orders/${order.id}/transition`, { status: 'dispatched', version: cur.version, tracking: { number: 'TRK-MG-1', carrier: 'Delhivery' } }, admin);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    await t.pump();
    expect(magentoControl.shipments(id, o.id)).toEqual([expect.objectContaining({ tracks: [expect.objectContaining({ track_number: 'TRK-MG-1', title: 'Delhivery' })] })]);
    expect((await jobs()).find((j) => j.type === 'order_status')).toMatchObject({ status: 'succeeded' });
  });

  it('pushes a stock change to Magento in one inventory sync', async () => {
    const { v } = await publish();
    expect((await c.post('/api/v1/inventory/adjust', { variantId: v.variantId, warehouseId: wh.id, setOnHand: 40, reason: 'recount' }, admin)).status).toBe(200);
    expect((await c.post(`/api/v1/marketplace-accounts/${accountId}/inventory-sync`, {}, admin)).status).toBe(202);
    await t.pump();
    expect(magentoControl.listing(id, v.sku)!.quantity).toBe(40);
    expect((await jobs()).find((j) => j.type === 'inventory')).toMatchObject({ status: 'succeeded' });
  });
});
