import {
  ConnectorError,
  type ConnectorContext, type ConnectorCredentials, type CredentialSet, type HttpTransport, type InternalOrderStatus, type InventoryUpdate, type ListingInput, type ListingPreview,
  type ListingResult, type ListingStatusReport, type MarketplaceConnector, type NormalizedOrder, type NormalizedProduct, type NormalizedWebhook, type OperationResult, type Paged,
  type PriceUpdate, type RemoteAccount, toMinor,
} from '@oms/marketplace-core';
import { capabilities, polling, readiness } from './capabilities';
import { PER_PAGE, WooClient } from './client';
import type { WcProduct } from './dto';
import { normalizeSiteUrl, selectTarget, siteOf, targetOf } from './environment';
import { CLOSED, NOT_AN_ORDER, buildProduct, issuesFromError, mapOrder, mapProductReport, mapProductToProduct, priceFields } from './mappers';
import { wooSimulator } from './simulator';
import { parseWebhook, verifyWebhook } from './webhooks';

export interface WooOptions { simulator?: HttpTransport }

/** a store with more variable products than this is read page by page through the catalogue import, not scanned for one SKU */
const MAX_SCAN_PAGES = 20;
const SCOPES = ['read_write'];

const rejected = (sku: string | undefined, e: ConnectorError): OperationResult => ({ externalSku: sku, ok: false, errorCode: e.code, message: e.message });
/** a validation failure is a business answer (reported per item); anything else (auth, outage, throttling) must abort so the engine retries */
const isBusinessError = (e: unknown): e is ConnectorError => e instanceof ConnectorError && e.kind === 'permanent';
const notFound = (e: unknown): boolean => e instanceof ConnectorError && e.code === 'not_found';

/** the thing a SKU points at: a simple product, or a variation (then `parentId` is the variable product it belongs to) */
interface Hit { item: WcProduct; parentId?: number }

export class WooCommerceConnector implements MarketplaceConnector {
  readonly code = 'woocommerce' as const;
  readonly displayName = 'WooCommerce';
  readonly implementation = 'beta' as const;
  readonly capabilities = capabilities;
  readonly readiness = readiness;
  readonly polling = polling;
  readonly webhook = { signatureHeader: 'x-wc-webhook-signature', algorithm: 'HMAC-SHA256 (base64) of the raw body', description: 'In WooCommerce > Settings > Advanced > Webhooks add webhooks for Order created, Order updated and Product updated, with this URL as the delivery URL and the secret below as the secret' };

  private readonly simulator: HttpTransport;
  constructor(opts: WooOptions = {}) { this.simulator = opts.simulator ?? wooSimulator; }

  private client(ctx: ConnectorContext): WooClient { return WooClient.from(ctx, targetOf(ctx, this.simulator).transport, siteOf(ctx.credentials, ctx.config)); }

  /** SKU -> product or variation. A direct SKU lookup first (simple products, and variations on stores that return them), then the variations of the variable products. */
  private async resolve(client: WooClient, skus: string[]): Promise<Map<string, Hit>> {
    const found = new Map<string, Hit>();
    for (const sku of new Set(skus)) {
      const hit = (await client.products({ page: 1, perPage: 10, sku })).find((p) => p.sku === sku);
      if (hit) found.set(sku, { item: hit, parentId: hit.parent_id || undefined });
    }
    if (skus.some((s) => !found.has(s))) {
      for (let page = 1; page <= MAX_SCAN_PAGES && skus.some((s) => !found.has(s)); page++) {
        const parents = await client.products({ page, perPage: PER_PAGE, type: 'variable' });
        for (const parent of parents) {
          for (const v of await client.variations(parent.id)) if (v.sku && skus.includes(v.sku) && !found.has(v.sku)) found.set(v.sku, { item: v, parentId: parent.id });
        }
        if (parents.length < PER_PAGE) break;
      }
    }
    return found;
  }

  private update(client: WooClient, hit: Hit, body: Record<string, unknown>): Promise<WcProduct> {
    return hit.parentId ? client.updateVariation(hit.parentId, hit.item.id, body) : client.updateProduct(hit.item.id, body);
  }

  // ---------------------------------------------------------------- authorization (the seller pastes a REST API key)
  async authenticate({ credentials, mode, config }: { credentials: ConnectorCredentials; mode?: 'live' | 'sandbox'; config?: Record<string, unknown> }): Promise<CredentialSet & { externalAccountId: string }> {
    const key = typeof credentials.consumerKey === 'string' ? credentials.consumerKey.trim() : '';
    const secret = typeof credentials.consumerSecret === 'string' ? credentials.consumerSecret.trim() : '';
    if (!key || !secret || !(credentials.siteUrl ?? config?.siteUrl)) throw new ConnectorError('auth', 'siteUrl, consumerKey and consumerSecret are required', { code: 'invalid_credentials' });
    if (!key.startsWith('ck_') || !secret.startsWith('cs_')) throw new ConnectorError('auth', 'A WooCommerce REST API key looks like ck_... (consumer key) and cs_... (consumer secret)', { code: 'invalid_credentials' });
    const site = normalizeSiteUrl(credentials.siteUrl ?? config?.siteUrl);
    const target = selectTarget({ mode, config, site }, this.simulator);
    const status = await new WooClient(target.transport, site, key, secret).systemStatus();
    if (!status?.environment) throw new ConnectorError('auth', 'This address does not answer like a WooCommerce store', { code: 'not_woocommerce' });
    return { externalAccountId: site.replace(/^https:\/\//, ''), credentials: { siteUrl: site, consumerKey: key, consumerSecret: secret }, scopes: SCOPES };
  }

  async verifyConnection(ctx: ConnectorContext): Promise<{ ok: boolean; message?: string }> {
    const s = await this.client(ctx).systemStatus();
    return { ok: true, message: `Store ${s.environment.home_url} (WooCommerce ${s.environment.version}) is reachable` };
  }

  async getAccount(ctx: ConnectorContext): Promise<RemoteAccount> {
    const s = await this.client(ctx).systemStatus();
    return { externalAccountId: siteOf(ctx.credentials, ctx.config).replace(/^https:\/\//, ''), displayName: s.environment.home_url.replace(/^https:\/\//, ''), region: 'IN', status: 'active', scopes: SCOPES };
  }

  // ---------------------------------------------------------------- catalogue (cursor = the page number)
  async importProducts(ctx: ConnectorContext, { cursor, limit = 10 }: { cursor?: string | null; limit?: number }): Promise<Paged<NormalizedProduct>> {
    const client = this.client(ctx);
    const take = Math.min(limit, PER_PAGE);
    const page = Math.max(1, Number(cursor) || 1);
    const products = await client.products({ page, perPage: take });
    const items: NormalizedProduct[] = [];
    for (const p of products) {
      if (p.type === 'variable') { for (const v of await client.variations(p.id)) if (v.sku) items.push(mapProductToProduct(v, p)); }
      else if (p.sku) items.push(mapProductToProduct(p));
    }
    return { items, nextCursor: products.length === take ? String(page + 1) : null };
  }

  // ---------------------------------------------------------------- listings (a product is live as soon as it is published: no review step)
  previewListing(input: ListingInput): ListingPreview {
    const warnings: string[] = [];
    if (!input.imageUrls?.length) warnings.push('No image URLs: the product page will have no pictures');
    if (!input.mrpMinor) warnings.push('No MRP: the regular price will equal the selling price and no sale price is shown');
    return { endpoint: 'POST /wp-json/wc/v3/products', payload: buildProduct(input, 'create'), warnings };
  }

  async createListing(ctx: ConnectorContext, input: ListingInput): Promise<ListingResult> {
    try {
      const product = await this.client(ctx).createProduct(buildProduct(input, 'create'));
      return { externalListingId: String(product.id), status: 'active', marketplaceStatus: product.status, issues: [] };
    } catch (e) {
      if (!isBusinessError(e)) throw e;
      return { externalListingId: input.externalSku, status: 'correction_required', marketplaceStatus: 'rejected', issues: issuesFromError(e.message, e.code, e.opts.field) };
    }
  }

  async updateListing(ctx: ConnectorContext, input: ListingInput & { externalListingId: string }): Promise<ListingResult> {
    const client = this.client(ctx);
    try {
      const hit = await this.find(client, input.externalSku, input.externalListingId);
      if (!hit) return { externalListingId: input.externalListingId, status: 'correction_required', marketplaceStatus: 'rejected', issues: [{ code: 'not_found', message: `No WooCommerce product has the SKU ${input.externalSku}`, severity: 'error' }] };
      const { type: _type, name, description, ...body } = buildProduct(input, 'update') as ReturnType<typeof buildProduct> & { type?: string };
      void _type;
      // a variation takes its name from the parent product: only price, stock and SKU are sent for it
      const fields = hit.parentId ? { sku: body.sku, regular_price: body.regular_price, sale_price: body.sale_price, ...(body.manage_stock ? { manage_stock: true, stock_quantity: body.stock_quantity } : {}), status: 'publish' } : { name, description, ...body };
      const product = await this.update(client, hit, fields);
      return { externalListingId: String(product.id), status: 'active', marketplaceStatus: product.status, issues: [] };
    } catch (e) {
      if (!isBusinessError(e)) throw e;
      return { externalListingId: input.externalListingId, status: 'correction_required', marketplaceStatus: 'rejected', issues: issuesFromError(e.message, e.code, e.opts.field) };
    }
  }

  /** by the listing id when known (a product), else by SKU (which also finds variations) */
  private async find(client: WooClient, sku: string, listingId?: string): Promise<Hit | undefined> {
    if (listingId) {
      try {
        const p = await client.product(listingId);
        if (!p.sku || p.sku === sku) return { item: p, parentId: p.parent_id || undefined };
      } catch (e) { if (!notFound(e)) throw e; }
    }
    return (await this.resolve(client, [sku])).get(sku);
  }

  async getListingStatus(ctx: ConnectorContext, { externalSku, externalListingId }: { externalSku: string; externalListingId?: string }): Promise<ListingStatusReport> {
    const hit = await this.find(this.client(ctx), externalSku, externalListingId);
    if (!hit) throw new ConnectorError('permanent', `No WooCommerce product has the SKU ${externalSku}`, { code: 'not_found' });
    return mapProductReport(hit.item);
  }

  /** unpublishing = draft (a variation: private): the product stays in the admin with its history, but the storefront no longer sells it */
  async deactivateListing(ctx: ConnectorContext, { externalSku, externalListingId }: { externalSku: string; externalListingId?: string }): Promise<OperationResult> {
    const client = this.client(ctx);
    try {
      const hit = await this.find(client, externalSku, externalListingId);
      if (!hit) return { externalSku, ok: false, errorCode: 'not_found', message: `No WooCommerce product has the SKU ${externalSku}` };
      await this.update(client, hit, { status: hit.parentId ? 'private' : 'draft' });
      return { externalSku, ok: true };
    } catch (e) {
      if (isBusinessError(e)) return rejected(externalSku, e);
      throw e;
    }
  }

  // ---------------------------------------------------------------- inventory / pricing (one call per SKU)
  async pushInventory(ctx: ConnectorContext, updates: InventoryUpdate[]): Promise<OperationResult[]> {
    const client = this.client(ctx);
    const known = await this.resolve(client, updates.map((u) => u.externalSku));
    const out: OperationResult[] = [];
    for (const u of updates) {
      const hit = known.get(u.externalSku);
      if (!hit) { out.push({ externalSku: u.externalSku, ok: false, errorCode: 'not_found', message: `No WooCommerce product has the SKU ${u.externalSku}` }); continue; }
      try {
        await this.update(client, hit, { manage_stock: true, stock_quantity: u.quantity });
        out.push({ externalSku: u.externalSku, ok: true });
      } catch (e) {
        if (!isBusinessError(e)) throw e;
        out.push(rejected(u.externalSku, e));
      }
    }
    return out;
  }

  /** the new price becomes the selling price: when the product shows a higher regular price (MRP) it stays and the new price is the sale price */
  async pushPrices(ctx: ConnectorContext, updates: PriceUpdate[]): Promise<OperationResult[]> {
    const client = this.client(ctx);
    const known = await this.resolve(client, updates.map((u) => u.externalSku));
    const out: OperationResult[] = [];
    for (const u of updates) {
      const hit = known.get(u.externalSku);
      if (!hit) { out.push({ externalSku: u.externalSku, ok: false, errorCode: 'not_found', message: `No WooCommerce product has the SKU ${u.externalSku}` }); continue; }
      try {
        const regular = hit.item.regular_price ? toMinor(hit.item.regular_price) : 0;
        await this.update(client, hit, priceFields(u.priceMinor, regular > u.priceMinor ? regular : undefined));
        out.push({ externalSku: u.externalSku, ok: true });
      } catch (e) {
        if (!isBusinessError(e)) throw e;
        out.push(rejected(u.externalSku, e));
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- orders (cursor = the page number)
  async fetchOrders(ctx: ConnectorContext, { since, cursor }: { since: Date; cursor?: string | null }): Promise<Paged<NormalizedOrder>> {
    const page = Math.max(1, Number(cursor) || 1);
    const orders = await this.client(ctx).orders({ modifiedAfter: since, page });
    return { items: orders.filter((o) => !NOT_AN_ORDER.has(o.status)).map(mapOrder), nextCursor: orders.length === PER_PAGE ? String(page + 1) : null };
  }

  async getOrder(ctx: ConnectorContext, { externalOrderId }: { externalOrderId: string }): Promise<NormalizedOrder | null> {
    try {
      const o = await this.client(ctx).order(externalOrderId);
      return NOT_AN_ORDER.has(o.status) ? null : mapOrder(o);
    } catch (e) {
      if (notFound(e)) return null;
      throw e;
    }
  }

  /** the only thing a seller tells WooCommerce about an order is "shipped" (status completed, with the tracking recorded) */
  canRequestOrderStatus(status: InternalOrderStatus): boolean { return status === 'dispatched'; }

  async updateOrderStatus(ctx: ConnectorContext, input: { externalOrderId: string; status: InternalOrderStatus; tracking?: { number: string; carrier: string } }): Promise<OperationResult & { marketplaceStatus?: string }> {
    if (input.status !== 'dispatched') return { ok: false, errorCode: 'UNSUPPORTED_STATUS', message: `WooCommerce cannot be told "${input.status}"` };
    const client = this.client(ctx);
    try {
      const order = await client.order(input.externalOrderId);
      if (CLOSED.has(order.status)) return { ok: false, errorCode: 'NOTHING_TO_FULFIL', message: 'The order has nothing left to fulfil (already completed, cancelled or refunded)' };
      if (order.status === 'pending' || order.status === 'on-hold') return { ok: false, errorCode: 'AWAITING_PAYMENT', message: 'The order is still awaiting payment and cannot be shipped' };
      const t = input.tracking;
      await client.updateOrder(order.id, { status: 'completed', ...(t ? { meta_data: [{ key: '_oms_tracking_number', value: t.number }, { key: '_oms_tracking_carrier', value: t.carrier }] } : {}) });
      if (t) await client.addOrderNote(order.id, `Shipped via ${t.carrier || 'courier'}, tracking number ${t.number}`);
      return { ok: true, marketplaceStatus: 'completed' };
    } catch (e) {
      if (isBusinessError(e)) return { ok: false, errorCode: e.code, message: e.message };
      throw e;
    }
  }

  async cancelOrder(ctx: ConnectorContext, { externalOrderId, reason }: { externalOrderId: string; reason?: string }): Promise<OperationResult> {
    const client = this.client(ctx);
    try {
      const order = await client.order(externalOrderId);
      if (CLOSED.has(order.status)) return { ok: false, errorCode: 'NOT_CANCELLABLE', message: `The order is already ${order.status}` };
      await client.updateOrder(order.id, { status: 'cancelled' });
      await client.addOrderNote(order.id, `Cancelled: ${reason ?? 'Cancelled by seller'}`);
      return { ok: true };
    } catch (e) {
      if (isBusinessError(e)) return { ok: false, errorCode: e.code, message: e.message };
      throw e;
    }
  }

  // ---------------------------------------------------------------- webhooks
  verifyWebhook(input: { headers: Record<string, string | undefined>; rawBody: Buffer; secret: string }): boolean { return verifyWebhook(input); }
  parseWebhook(input: { headers: Record<string, string | undefined>; body: unknown }): NormalizedWebhook | null { return parseWebhook(input); }
}
