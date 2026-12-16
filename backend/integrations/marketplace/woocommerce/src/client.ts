import { MarketplaceHttpClient, type ConnectorContext, type HttpTransport } from '@oms/marketplace-core';
import type { WcOrder, WcProduct, WcSystemStatus } from './dto';
import { apiBase, basicAuth } from './environment';
import { mapWooError } from './errors';

export const PER_PAGE = 100;

export class WooClient {
  private readonly http: MarketplaceHttpClient;
  constructor(transport: HttpTransport, site: string, key: string, secret: string) {
    this.http = new MarketplaceHttpClient({ baseUrl: `${apiBase(site)}/`, transport, mapError: (res) => mapWooError(res), headers: { authorization: basicAuth(key, secret), 'user-agent': 'OMS-Platform/1.0' } });
  }
  static from(ctx: ConnectorContext, transport: HttpTransport, site: string): WooClient { return new WooClient(transport, site, String(ctx.credentials.consumerKey ?? ''), String(ctx.credentials.consumerSecret ?? '')); }

  async systemStatus(): Promise<WcSystemStatus> { return (await this.http.get<WcSystemStatus>('system_status')).body; }

  async products(o: { page: number; perPage: number; sku?: string; type?: string }): Promise<WcProduct[]> {
    return (await this.http.get<WcProduct[]>('products', { page: o.page, per_page: o.perPage, orderby: 'id', order: 'asc', ...(o.sku ? { sku: o.sku } : {}), ...(o.type ? { type: o.type } : {}) })).body;
  }
  async product(id: string | number): Promise<WcProduct> { return (await this.http.get<WcProduct>(`products/${id}`)).body; }
  async createProduct(body: unknown): Promise<WcProduct> { return (await this.http.post<WcProduct>('products', body)).body; }
  async updateProduct(id: number, body: unknown): Promise<WcProduct> { return (await this.http.put<WcProduct>(`products/${id}`, body)).body; }
  async variations(productId: number, page = 1): Promise<WcProduct[]> { return (await this.http.get<WcProduct[]>(`products/${productId}/variations`, { page, per_page: PER_PAGE })).body; }
  async updateVariation(productId: number, id: number, body: unknown): Promise<WcProduct> { return (await this.http.put<WcProduct>(`products/${productId}/variations/${id}`, body)).body; }

  async orders(o: { modifiedAfter: Date; page: number }): Promise<WcOrder[]> {
    return (await this.http.get<WcOrder[]>('orders', { modified_after: o.modifiedAfter.toISOString(), dates_are_gmt: true, orderby: 'id', order: 'asc', page: o.page, per_page: PER_PAGE })).body;
  }
  async order(id: string | number): Promise<WcOrder> { return (await this.http.get<WcOrder>(`orders/${id}`)).body; }
  async updateOrder(id: string | number, body: unknown): Promise<WcOrder> { return (await this.http.put<WcOrder>(`orders/${id}`, body)).body; }
  async addOrderNote(id: string | number, note: string): Promise<void> { await this.http.post(`orders/${id}/notes`, { note, customer_note: false }); }
}
