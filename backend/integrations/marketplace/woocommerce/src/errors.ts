import { ConnectorError, defaultHttpError, parseRetryAfter, type HttpResponse } from '@oms/marketplace-core';
import type { WcError } from './dto';

/** WooCommerce answers a rejected write with `{ code: "product_invalid_sku", message: "Invalid or duplicated SKU." }` */
export function describeError(body: unknown): { code?: string; message: string; field?: string } | null {
  const b = body as WcError | null;
  if (!b || typeof b !== 'object' || typeof b.message !== 'string') return null;
  const field = b.data?.params ? Object.keys(b.data.params)[0] : undefined;
  return { code: b.code, message: b.message.replace(/<[^>]+>/g, '').slice(0, 300), field };
}

export function mapWooError(res: HttpResponse): ConnectorError | null {
  const d = describeError(res.body);
  const message = d?.message ?? `WooCommerce request failed (HTTP ${res.status})`;
  const code = d?.code ?? '';
  // WooCommerce answers 401 BOTH for a wrong key AND for a read-only key that tries to write ("woocommerce_rest_cannot_create").
  // Only the first means the account is broken; the second must not switch the whole account off.
  if (res.status === 401 && /cannot_(create|edit|delete|batch|view)/.test(code)) return new ConnectorError('permanent', `${message} (give the API key Read/Write permission)`, { code: 'scope_missing' });
  if (res.status === 401) return new ConnectorError('auth', message, { code: 'invalid_credentials' });
  if (res.status === 403) return new ConnectorError('permanent', message, { code: 'scope_missing' });
  if (res.status === 404 && (code === 'rest_no_route' || code === '')) return new ConnectorError('permanent', 'The WooCommerce REST API was not found: WooCommerce must be active and "Post name" permalinks enabled', { code: 'api_unavailable' });
  if (res.status === 404) return new ConnectorError('permanent', message, { code: 'not_found' });
  if (res.status === 429) return new ConnectorError('rate_limited', message, { code: 'rate_limited', retryAfterMs: parseRetryAfter(res.headers) ?? 2000 });
  if (res.status === 400 || res.status === 409 || res.status === 422) return new ConnectorError('permanent', message, { code: code === 'product_invalid_sku' || code === 'woocommerce_rest_product_sku_already_exists' ? 'validation_failed' : (code || 'bad_request'), field: d?.field });
  if (res.status >= 500) return new ConnectorError('transient', message, { code: `http_${res.status}`, retryAfterMs: parseRetryAfter(res.headers) });
  return res.status >= 400 ? defaultHttpError(res) : null;
}
