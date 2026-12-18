import { MarketplaceHttpClient, ConnectorError, type ConnectorContext, type HttpTransport } from '@oms/marketplace-core';
import type { MgOrder, MgProduct, MgSearchResult } from './dto';
import { apiBase, storeCodeOf } from './environment';
import { mapMagentoError } from './errors';

export const PER_PAGE = 100;

export interface Filter { field: string; value: string | number; condition?: 'eq' | 'gt' | 'gteq' | 'lt' | 'in' | 'like' }
/** `searchCriteria[filter_groups][i][filters][0][...]`: every filter is its own group (AND), pageSize / currentPage / one sort order */
export function searchCriteria(o: { filters?: Filter[]; page: number; pageSize: number; sort?: { field: string; direction: 'ASC' | 'DESC' } }): Record<string, string | number> {
  const q: Record<string, string | number> = { 'searchCriteria[pageSize]': o.pageSize, 'searchCriteria[currentPage]': o.page };
  (o.filters ?? []).forEach((f, i) => {
    q[`searchCriteria[filter_groups][${i}][filters][0][field]`] = f.field;
    q[`searchCriteria[filter_groups][${i}][filters][0][value]`] = f.value;
    q[`searchCriteria[filter_groups][${i}][filters][0][condition_type]`] = f.condition ?? 'eq';
  });
  if (o.sort) { q['searchCriteria[sortOrders][0][field]'] = o.sort.field; q['searchCriteria[sortOrders][0][direction]'] = o.sort.direction; }
  return q;
}

const encode = (sku: string): string => encodeURIComponent(sku);
/** Magento answers an HTML page (200) for a domain that is not Magento: a search result must be a JSON object with `items` */
function asSearch<T>(body: unknown): MgSearchResult<T> {
  const b = body as Partial<MgSearchResult<T>> | null;
  if (!b || typeof b !== 'object' || !Array.isArray(b.items)) throw new ConnectorError('permanent', 'This address does not answer like a Magento store', { code: 'not_magento' });
  return { items: b.items, total_count: Number(b.total_count ?? b.items.length) };
}

export class MagentoClient {
  private readonly http: MarketplaceHttpClient;
  constructor(transport: HttpTransport, site: string, token: string, storeCode?: string) {
    this.http = new MarketplaceHttpClient({ baseUrl: `${apiBase(site, storeCode)}/`, transport, mapError: (res) => mapMagentoError(res), headers: { authorization: `Bearer ${token}`, 'user-agent': 'OMS-Platform/1.0' } });
  }
  static from(ctx: ConnectorContext, transport: HttpTransport, site: string): MagentoClient { return new MagentoClient(transport, site, String(ctx.credentials.accessToken ?? ''), storeCodeOf(ctx.config)); }

  async products(o: { page: number; pageSize: number; filters?: Filter[] }): Promise<MgSearchResult<MgProduct>> {
    return asSearch<MgProduct>((await this.http.get<unknown>('products', searchCriteria({ ...o, sort: { field: 'entity_id', direction: 'ASC' } }))).body);
  }
  async product(sku: string): Promise<MgProduct> { return (await this.http.get<MgProduct>(`products/${encode(sku)}`)).body; }
  async createProduct(product: unknown): Promise<MgProduct> { return (await this.http.post<MgProduct>('products', { product })).body; }
  async updateProduct(sku: string, product: unknown): Promise<MgProduct> { return (await this.http.put<MgProduct>(`products/${encode(sku)}`, { product })).body; }

  /** MSI: one call for many SKUs; answers `[]` when everything was saved */
  async saveSourceItems(items: Array<{ sku: string; source_code: string; quantity: number; status: 0 | 1 }>): Promise<void> { await this.http.post('inventory/source-items', { sourceItems: items }); }
  /** the single-stock API of a store without the MSI modules (stock item 1 = the default stock) */
  async saveLegacyStock(sku: string, qty: number): Promise<void> { await this.http.put(`products/${encode(sku)}/stockItems/1`, { stockItem: { qty, is_in_stock: qty > 0, manage_stock: true } }); }

  async orders(o: { updatedAfter: Date; page: number }): Promise<MgSearchResult<MgOrder>> {
    const at = o.updatedAfter.toISOString().slice(0, 19).replace('T', ' ');
    return asSearch<MgOrder>((await this.http.get<unknown>('orders', searchCriteria({ filters: [{ field: 'updated_at', value: at, condition: 'gt' }], page: o.page, pageSize: PER_PAGE, sort: { field: 'updated_at', direction: 'ASC' } }))).body);
  }
  async order(id: string | number): Promise<MgOrder> { return (await this.http.get<MgOrder>(`orders/${id}`)).body; }
  async ship(orderId: number, body: unknown): Promise<unknown> { return (await this.http.post<unknown>(`order/${orderId}/ship`, body)).body; }
  async cancel(orderId: number): Promise<boolean> { return (await this.http.post<unknown>(`orders/${orderId}/cancel`, {})).body === true; }
  async addComment(orderId: number, status: string, comment: string): Promise<void> {
    await this.http.post(`orders/${orderId}/comments`, { statusHistory: { comment, is_customer_notified: 0, is_visible_on_front: 0, parent_id: orderId, status } });
  }
}
