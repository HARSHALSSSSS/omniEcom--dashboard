import { ConnectorError, defaultHttpError, parseRetryAfter, type HttpResponse } from '@oms/marketplace-core';
import type { MgError } from './dto';

/** Magento puts `%1` / `%name` placeholders in `message` and the values in `parameters` (an array, or an object keyed by name) */
export function describeError(body: unknown): { message: string; field?: string } | null {
  const b = body as MgError | null;
  if (!b || typeof b !== 'object' || typeof b.message !== 'string') return null;
  let message = b.message;
  let field: string | undefined;
  const p = b.parameters;
  if (Array.isArray(p)) { p.forEach((v, i) => { message = message.split(`%${i + 1}`).join(String(v)); }); field = typeof p[0] === 'string' && /^[a-z_]+$/.test(p[0]) ? p[0] : undefined; }
  else if (p && typeof p === 'object') {
    for (const [k, v] of Object.entries(p as Record<string, unknown>)) message = message.split(`%${k}`).join(String(v));
    field = (p as Record<string, unknown>).fieldName ? String((p as Record<string, unknown>).fieldName) : undefined;
  }
  return { message: message.replace(/<[^>]+>/g, '').slice(0, 300), field };
}

const ACL = /Magento_[A-Za-z]+::[A-Za-z_]+/;

export function mapMagentoError(res: HttpResponse): ConnectorError | null {
  const d = describeError(res.body);
  const message = d?.message ?? `Magento request failed (HTTP ${res.status})`;
  // Magento answers 401 for a wrong / revoked token AND for a token that lacks an ACL resource ("... isn't authorized to access Magento_Sales::sales_order").
  // Only the first means the account is broken; the second must not switch the whole account off.
  if (res.status === 401 && ACL.test(message)) return new ConnectorError('permanent', `${message} (give the integration this permission under System > Extensions > Integrations > API)`, { code: 'scope_missing' });
  if (res.status === 401) return new ConnectorError('auth', `${message} (check the access token; in Stores > Configuration > Services > OAuth enable "Allow OAuth Access Tokens to be used as standalone Bearer tokens")`, { code: 'invalid_credentials' });
  if (res.status === 403) return new ConnectorError('permanent', message, { code: 'scope_missing' });
  // "Request does not match any route." (also a non-JSON 404 page): wrong address / not Magento / the module behind the endpoint is not installed
  if (res.status === 404 && (!d || /does not match any route/i.test(message))) return new ConnectorError('permanent', 'The Magento REST API (or this endpoint) was not found at this address', { code: 'route_not_found' });
  if (res.status === 404) return new ConnectorError('permanent', message, { code: 'not_found' });
  if (res.status === 429) return new ConnectorError('rate_limited', message, { code: 'rate_limited', retryAfterMs: parseRetryAfter(res.headers) ?? 2000 });
  if (res.status === 400 || res.status === 409 || res.status === 422) return new ConnectorError('permanent', message, { code: 'validation_failed', field: d?.field });
  if (res.status >= 500) return new ConnectorError('transient', message, { code: `http_${res.status}`, retryAfterMs: parseRetryAfter(res.headers) });
  return res.status >= 400 ? defaultHttpError(res) : null;
}
