/**
 * WooCommerce REST API (v3) wire types: the subset the connector uses. Money is a decimal string, ids are numbers.
 * Field names follow the public WooCommerce REST API documentation.
 */
export interface WcImage { id?: number; src: string }
export interface WcProduct {
  id: number; parent_id?: number; name: string; type: 'simple' | 'variable' | 'variation' | 'grouped' | 'external' | string; status: 'publish' | 'draft' | 'pending' | 'private' | string;
  sku: string; description?: string; price: string; regular_price: string; sale_price: string; manage_stock: boolean; stock_quantity: number | null; stock_status?: string;
  images: WcImage[]; categories?: Array<{ id: number; name: string }>; variations?: number[]; date_modified_gmt: string; global_unique_id?: string;
}
export interface WcSystemStatus { environment: { site_url: string; home_url: string; version: string; wp_version?: string }; settings: { currency: string } }

export interface WcTaxLine { id?: number; rate_code?: string; tax_total?: string }
export interface WcLineItem { id: number; name: string; product_id: number; variation_id: number; quantity: number; sku: string | null; price: number | string; subtotal: string; total: string; subtotal_tax: string; total_tax: string; taxes?: WcTaxLine[] }
export interface WcAddress { first_name?: string; last_name?: string; address_1?: string; address_2?: string; city?: string; state?: string; postcode?: string; country?: string; email?: string; phone?: string }
export interface WcMeta { id?: number; key: string; value: unknown }
export type WcOrderStatus = 'pending' | 'processing' | 'on-hold' | 'completed' | 'cancelled' | 'refunded' | 'failed' | 'trash' | 'checkout-draft' | 'auto-draft' | 'draft';
export interface WcOrder {
  id: number; number: string; status: WcOrderStatus | string; currency: string; date_created_gmt: string; date_modified_gmt: string; date_completed_gmt?: string | null; date_paid_gmt?: string | null;
  total: string; total_tax: string; shipping_total: string; discount_total: string; prices_include_tax: boolean;
  payment_method: string; payment_method_title: string; transaction_id?: string;
  billing: WcAddress; shipping: WcAddress; line_items: WcLineItem[]; meta_data: WcMeta[];
}
/** WordPress REST errors: `{ code, message, data: { status } }` */
export interface WcError { code?: string; message?: string; data?: { status?: number; params?: Record<string, string> } }
