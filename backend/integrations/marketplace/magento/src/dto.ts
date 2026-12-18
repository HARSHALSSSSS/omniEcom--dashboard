/**
 * Magento 2 / Adobe Commerce (PaaS) REST wire types: the subset the connector uses. Money is a JSON number in major units, ids are numbers.
 * Field names follow the public REST reference; the order JSON shape is from the REST reference and has not been checked against a live store.
 */
export interface MgAttribute { attribute_code: string; value: unknown }
export interface MgStockItem { qty?: number; is_in_stock?: boolean; manage_stock?: boolean }
export interface MgProduct {
  id: number; sku: string; name: string; attribute_set_id?: number; price?: number; status: 1 | 2 | number; visibility?: number; type_id: 'simple' | 'virtual' | 'configurable' | 'grouped' | 'bundle' | 'downloadable' | string;
  created_at?: string; updated_at?: string; weight?: number;
  extension_attributes?: { stock_item?: MgStockItem; category_links?: Array<{ category_id: string }> };
  custom_attributes?: MgAttribute[]; media_gallery_entries?: Array<{ file?: string; media_type?: string; disabled?: boolean }>;
}
export interface MgSearchResult<T> { items: T[]; total_count: number }
export interface MgAddress {
  firstname?: string; lastname?: string; street?: string[]; city?: string; region?: string; region_code?: string; postcode?: string; country_id?: string; telephone?: string; email?: string;
}
export interface MgOrderItem {
  item_id: number; sku: string; name: string; product_id?: number; product_type?: string; parent_item_id?: number | null; is_virtual?: number | boolean;
  qty_ordered: number; qty_shipped?: number; qty_canceled?: number; qty_refunded?: number; qty_invoiced?: number;
  price: number; row_total: number; tax_amount?: number; discount_amount?: number;
}
export interface MgOrder {
  entity_id: number; increment_id: string; state: string; status: string; order_currency_code: string; created_at: string; updated_at: string;
  grand_total: number; subtotal?: number; tax_amount?: number; shipping_amount?: number; discount_amount?: number;
  customer_email?: string; customer_firstname?: string; customer_lastname?: string;
  billing_address?: MgAddress; payment?: { method?: string; additional_information?: unknown[] }; items: MgOrderItem[];
  extension_attributes?: { shipping_assignments?: Array<{ shipping?: { address?: MgAddress; method?: string } }> };
}
/** Magento errors: `{ message: "... %1 ...", parameters: ["x"] | { name: "x" } }` */
export interface MgError { message?: string; parameters?: unknown; errors?: unknown }
