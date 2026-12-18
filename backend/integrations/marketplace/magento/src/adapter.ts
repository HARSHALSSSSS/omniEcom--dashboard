import {
  ConnectorError,
  type ConnectorContext, type ConnectorCredentials, type CredentialSet, type HttpTransport, type InternalOrderStatus, type InventoryUpdate, type ListingInput, type ListingPreview,
  type ListingResult, type ListingStatusReport, type MarketplaceConnector, type NormalizedOrder, type NormalizedProduct, type OperationResult, type Paged,
  type PriceUpdate, type RemoteAccount,
} from '@oms/marketplace-core';
import { capabilities, polling, readiness } from './capabilities';
import { MagentoClient, PER_PAGE } from './client';
import type { MgProduct } from './dto';
import { normalizeSiteUrl, selectTarget, siteOf, sourceCodeOf, storeCodeOf, targetOf } from './environment';
import { AWAITING_PAYMENT, CLOSED, buildProduct, isSellable, issuesFromError, mapOrder, mapProductReport, mapProductToProduct, priceAttributes, sellingPrice, toShip } from './mappers';
import { magentoSimulator } from './simulator';

export interface MagentoOptions { simulator?: HttpTransport }

const SCOPES = ['Magento_Catalog::products', 'Magento_CatalogInventory::cataloginventory', 'Magento_Sales::sales_order', 'Magento_Sales::ship', 'Magento_Sales::cancel'];

/** a validation failure is a business answer (reported per item); anything else (auth, outage, throttling) must abort so the engine retries */
const isBusinessError = (e: unknown): e is ConnectorError => e instanceof ConnectorError && e.kind === 'permanent';
const notFound = (e: unknown): boolean => e instanceof ConnectorError && e.code === 'not_found';
const noRoute = (e: unknown): boolean => e instanceof ConnectorError && e.code === 'route_not_found';
const rejected = (sku: string | undefined, e: ConnectorError): OperationResult => ({ externalSku: sku, ok: false, errorCode: e.code, message: e.message });
const missing = (sku: string): OperationResult => ({ externalSku: sku, ok: false, errorCode: 'not_found', message: `No Magento product has the SKU ${sku}` });

export class MagentoConnector implements MarketplaceConnector {
  readonly code = 'magento' as const;
  readonly displayName = 'Magento';
  readonly implementation = 'beta' as const;
  readonly capabilities = capabilities;
  readonly readiness = readiness;
  readonly polling = polling;

  private readonly simulator: HttpTransport;
  constructor(opts: MagentoOptions = {}) { this.simulator = opts.simulator ?? magentoSimulator; }

  private client(ctx: ConnectorContext): MagentoClient { return MagentoClient.from(ctx, targetOf(ctx, this.simulator).transport, siteOf(ctx.credentials, ctx.config)); }
  private site(ctx: ConnectorContext): string { return siteOf(ctx.credentials, ctx.config); }

  private async find(client: MagentoClient, sku: string): Promise<MgProduct | undefined> {
    try { return await client.product(sku); } catch (e) { if (notFound(e)) return undefined; throw e; }
  }

  // ---------------------------------------------------------------- authorization (the seller pastes an integration access token)
  async authenticate({ credentials, mode, config }: { credentials: ConnectorCredentials; mode?: 'live' | 'sandbox'; config?: Record<string, unknown> }): Promise<CredentialSet & { externalAccountId: string }> {
    const token = typeof credentials.accessToken === 'string' ? credentials.accessToken.trim() : '';
    if (!token || !(credentials.siteUrl ?? config?.siteUrl)) throw new ConnectorError('auth', 'siteUrl and accessToken are required', { code: 'invalid_credentials' });
    if (/\s/.test(token) || token.length < 8) throw new ConnectorError('auth', 'That does not look like a Magento access token: copy the "Access Token" shown after activating the integration', { code: 'invalid_credentials' });
    const site = normalizeSiteUrl(credentials.siteUrl ?? config?.siteUrl);
    const target = selectTarget({ mode, config, site }, this.simulator);
    const client = new MagentoClient(target.transport, site, token, storeCodeOf(config));
    try { await client.products({ page: 1, pageSize: 1 }); } catch (e) {
      if (noRoute(e)) throw new ConnectorError('permanent', 'The Magento REST API was not found at this address: check the store address', { code: 'api_unavailable' });
      throw e;
    }
    // the account also needs the order permission (a read-only catalogue token would connect and then fail every sync)
    await client.orders({ updatedAfter: new Date(), page: 1 });
    return { externalAccountId: site.replace(/^https:\/\//, ''), credentials: { siteUrl: site, accessToken: token }, scopes: SCOPES };
  }

  async verifyConnection(ctx: ConnectorContext): Promise<{ ok: boolean; message?: string }> {
    const r = await this.client(ctx).products({ page: 1, pageSize: 1 });
    return { ok: true, message: `Store ${this.site(ctx).replace(/^https:\/\//, '')} is reachable (${r.total_count} products)` };
  }

  async getAccount(ctx: ConnectorContext): Promise<RemoteAccount> {
    const host = this.site(ctx).replace(/^https:\/\//, '');
    return { externalAccountId: host, displayName: host, region: 'IN', status: 'active', scopes: SCOPES };
  }

  // ---------------------------------------------------------------- catalogue (cursor = the page number)
  async importProducts(ctx: ConnectorContext, { cursor, limit = 10 }: { cursor?: string | null; limit?: number }): Promise<Paged<NormalizedProduct>> {
    const take = Math.min(limit, PER_PAGE);
    const page = Math.max(1, Number(cursor) || 1);
    const r = await this.client(ctx).products({ page, pageSize: take });
    const site = this.site(ctx);
    return { items: r.items.filter(isSellable).map((p) => mapProductToProduct(p, site)), nextCursor: page * take < r.total_count ? String(page + 1) : null };
  }

  // ---------------------------------------------------------------- listings (a product is live as soon as it is enabled: no review step)
  previewListing(input: ListingInput): ListingPreview {
    const warnings: string[] = [];
    if (input.imageUrls?.length) warnings.push('Magento takes images as uploaded files, not links: add the pictures in the Magento admin');
    else warnings.push('No image: the product page will have no pictures');
    if (!input.mrpMinor) warnings.push('No MRP: the regular price will equal the selling price');
    return { endpoint: 'POST /rest/V1/products', payload: { product: buildProduct(input, 'create') }, warnings };
  }

  /** stock is written through the stock API after the product exists (works with and without the MSI modules) */
  private async setStock(ctx: ConnectorContext, client: MagentoClient, sku: string, quantity: number): Promise<void> {
    try { await client.saveSourceItems([{ sku, source_code: sourceCodeOf(ctx.config), quantity, status: quantity > 0 ? 1 : 0 }]); } catch (e) {
      if (noRoute(e)) { await client.saveLegacyStock(sku, quantity); return; }
      throw e;
    }
  }

  async createListing(ctx: ConnectorContext, input: ListingInput): Promise<ListingResult> {
    const client = this.client(ctx);
    try {
      const product = await client.createProduct(buildProduct(input, 'create'));
      const issues: ListingResult['issues'] = [];
      if (input.quantity !== undefined) {
        try { await this.setStock(ctx, client, input.externalSku, input.quantity); } catch (e) {
          if (!isBusinessError(e)) throw e;
          issues.push({ code: 'stock_not_set', message: `The product was created but its stock was not set: ${e.message}`, attribute: 'quantity', severity: 'warning' });
        }
      }
      return { externalListingId: String(product.id), status: 'active', marketplaceStatus: 'enabled', issues };
    } catch (e) {
      if (!isBusinessError(e)) throw e;
      return { externalListingId: input.externalSku, status: 'correction_required', marketplaceStatus: 'rejected', issues: issuesFromError(e.message, e.code, e.opts.field) };
    }
  }

  async updateListing(ctx: ConnectorContext, input: ListingInput & { externalListingId: string }): Promise<ListingResult> {
    const client = this.client(ctx);
    try {
      if (!(await this.find(client, input.externalSku))) return { externalListingId: input.externalListingId, status: 'correction_required', marketplaceStatus: 'rejected', issues: [{ code: 'not_found', message: `No Magento product has the SKU ${input.externalSku}`, severity: 'error' }] };
      const product = await client.updateProduct(input.externalSku, buildProduct(input, 'update'));
      if (input.quantity !== undefined) await this.setStock(ctx, client, input.externalSku, input.quantity);
      return { externalListingId: String(product.id), status: 'active', marketplaceStatus: 'enabled', issues: [] };
    } catch (e) {
      if (!isBusinessError(e)) throw e;
      return { externalListingId: input.externalListingId, status: 'correction_required', marketplaceStatus: 'rejected', issues: issuesFromError(e.message, e.code, e.opts.field) };
    }
  }

  async getListingStatus(ctx: ConnectorContext, { externalSku }: { externalSku: string; externalListingId?: string }): Promise<ListingStatusReport> {
    const p = await this.find(this.client(ctx), externalSku);
    if (!p) throw new ConnectorError('permanent', `No Magento product has the SKU ${externalSku}`, { code: 'not_found' });
    return mapProductReport(p);
  }

  /** unpublishing = disabled: the product stays in the admin with its history, but the storefront no longer sells it */
  async deactivateListing(ctx: ConnectorContext, { externalSku }: { externalSku: string; externalListingId?: string }): Promise<OperationResult> {
    const client = this.client(ctx);
    try {
      if (!(await this.find(client, externalSku))) return missing(externalSku);
      await client.updateProduct(externalSku, { sku: externalSku, status: 2 });
      return { externalSku, ok: true };
    } catch (e) {
      if (isBusinessError(e)) return rejected(externalSku, e);
      throw e;
    }
  }

  // ---------------------------------------------------------------- inventory / pricing
  /** one MSI batch call; when the batch is refused each SKU is retried alone so one bad SKU does not hold the others back; without MSI: the single-stock API */
  async pushInventory(ctx: ConnectorContext, updates: InventoryUpdate[]): Promise<OperationResult[]> {
    const client = this.client(ctx);
    const source = sourceCodeOf(ctx.config);
    const row = (u: InventoryUpdate) => ({ sku: u.externalSku, source_code: source, quantity: u.quantity, status: (u.quantity > 0 ? 1 : 0) as 0 | 1 });
    const one = async (u: InventoryUpdate): Promise<OperationResult> => {
      try {
        await client.saveSourceItems([row(u)]);
        return { externalSku: u.externalSku, ok: true };
      } catch (e) {
        if (noRoute(e)) {
          try { await client.saveLegacyStock(u.externalSku, u.quantity); return { externalSku: u.externalSku, ok: true }; } catch (e2) {
            if (notFound(e2)) return missing(u.externalSku);
            if (isBusinessError(e2)) return rejected(u.externalSku, e2);
            throw e2;
          }
        }
        if (isBusinessError(e)) return notFound(e) ? missing(u.externalSku) : rejected(u.externalSku, e);
        throw e;
      }
    };
    if (updates.length <= 1) return Promise.all(updates.map(one));
    try {
      await client.saveSourceItems(updates.map(row));
      return updates.map((u) => ({ externalSku: u.externalSku, ok: true }));
    } catch (e) {
      if (!isBusinessError(e)) throw e;
      const out: OperationResult[] = [];
      for (const u of updates) out.push(await one(u));
      return out;
    }
  }

  /** the new price becomes the selling price: when the product shows a higher regular price (MRP) it stays and the new price is the special price */
  async pushPrices(ctx: ConnectorContext, updates: PriceUpdate[]): Promise<OperationResult[]> {
    const client = this.client(ctx);
    const out: OperationResult[] = [];
    for (const u of updates) {
      try {
        const p = await this.find(client, u.externalSku);
        if (!p) { out.push(missing(u.externalSku)); continue; }
        const regular = sellingPrice({ ...p, custom_attributes: [] })?.priceMinor ?? 0;
        await client.updateProduct(u.externalSku, { sku: u.externalSku, ...priceAttributes(u.priceMinor, regular > u.priceMinor ? regular : undefined) });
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
    const r = await this.client(ctx).orders({ updatedAfter: since, page });
    return { items: r.items.map(mapOrder), nextCursor: page * PER_PAGE < r.total_count ? String(page + 1) : null };
  }

  async getOrder(ctx: ConnectorContext, { externalOrderId }: { externalOrderId: string }): Promise<NormalizedOrder | null> {
    try { return mapOrder(await this.client(ctx).order(externalOrderId)); } catch (e) {
      if (notFound(e)) return null;
      throw e;
    }
  }

  /** the only thing a seller tells Magento about an order is "shipped" (a shipment, with its tracking number) */
  canRequestOrderStatus(status: InternalOrderStatus): boolean { return status === 'dispatched'; }

  async updateOrderStatus(ctx: ConnectorContext, input: { externalOrderId: string; status: InternalOrderStatus; tracking?: { number: string; carrier: string } }): Promise<OperationResult & { marketplaceStatus?: string }> {
    if (input.status !== 'dispatched') return { ok: false, errorCode: 'UNSUPPORTED_STATUS', message: `Magento cannot be told "${input.status}"` };
    const client = this.client(ctx);
    try {
      const order = await client.order(input.externalOrderId);
      const status = order.status || order.state;
      if (CLOSED.has(status) || CLOSED.has(order.state)) return { ok: false, errorCode: 'NOTHING_TO_FULFIL', message: 'The order has nothing left to fulfil (already complete, cancelled or closed)' };
      if (AWAITING_PAYMENT.has(status)) return { ok: false, errorCode: 'AWAITING_PAYMENT', message: `The order is "${status}" and cannot be shipped yet` };
      const items = toShip(order);
      if (!items.length) return { ok: false, errorCode: 'NOTHING_TO_FULFIL', message: 'Every item of the order is already shipped' };
      const t = input.tracking;
      await client.ship(order.entity_id, {
        items, notify: false, ...(t ? { tracks: [{ track_number: t.number, title: t.carrier || 'Courier', carrier_code: 'custom', order_id: order.entity_id }] } : {}),
      });
      const after = await client.order(order.entity_id);
      return { ok: true, marketplaceStatus: after.status || after.state };
    } catch (e) {
      if (isBusinessError(e)) return { ok: false, errorCode: e.code, message: e.message };
      throw e;
    }
  }

  async cancelOrder(ctx: ConnectorContext, { externalOrderId, reason }: { externalOrderId: string; reason?: string }): Promise<OperationResult> {
    const client = this.client(ctx);
    try {
      const order = await client.order(externalOrderId);
      const status = order.status || order.state;
      if (CLOSED.has(status) || CLOSED.has(order.state)) return { ok: false, errorCode: 'NOT_CANCELLABLE', message: `The order is already ${status}` };
      // Magento refuses to cancel what is shipped: that is a return, not a cancellation
      if (order.items.some((i) => (i.qty_shipped ?? 0) > 0)) return { ok: false, errorCode: 'NOT_CANCELLABLE', message: 'The order has already been shipped and cannot be cancelled' };
      if (!(await client.cancel(order.entity_id))) return { ok: false, errorCode: 'NOT_CANCELLABLE', message: 'Magento did not cancel the order (it may be invoiced: refund it in the Magento admin)' };
      try { await client.addComment(order.entity_id, 'canceled', `Cancelled: ${reason ?? 'Cancelled by seller'}`); } catch (e) { if (!isBusinessError(e)) throw e; /* the cancellation stands even when the note is refused */ }
      return { ok: true };
    } catch (e) {
      if (isBusinessError(e)) return { ok: false, errorCode: e.code, message: e.message };
      throw e;
    }
  }
}
