import { isIP } from 'node:net';
import { ConnectorError, type ConnectorContext, type HttpTransport } from '@oms/marketplace-core';
import { SafeFetchTransport } from './safe-transport';

const BLOCKED_SUFFIX = /\.(local|localhost|internal|lan|home|corp|intranet)$/i;

/**
 * Accepts "mystore.com", "https://mystore.com/" or a pasted admin URL and returns the canonical `https://mystore.com[/subdir]` (no trailing slash).
 * A Magento store lives on ANY domain, so the field is an SSRF surface: https only, a real domain name (no IP address, no localhost / internal
 * suffixes), no credentials, no port. The resolved addresses are checked again at request time (SafeFetchTransport).
 */
export function normalizeSiteUrl(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const bad = (message: string) => new ConnectorError('auth', message, { code: 'invalid_site_url' });
  if (!text) throw bad('Enter the store address, e.g. https://yourstore.com');
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^https:\/\//i.test(text)) throw bad('The store address must start with https://');
  let u: URL;
  try { u = new URL(/^https:\/\//i.test(text) ? text : `https://${text}`); } catch { throw bad('Enter a valid store address, e.g. https://yourstore.com'); }
  if (u.protocol !== 'https:') throw bad('The store address must start with https://');
  if (u.username || u.password) throw bad('Do not put a username or password in the store address');
  if (u.port) throw bad('Custom ports are not supported');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host.includes('.') || isIP(host.replace(/^\[|\]$/g, '')) || host.startsWith('[') || BLOCKED_SUFFIX.test(host)) throw bad('Enter the public domain name of the store (not an IP address or a local address)');
  // an admin / REST URL, "index.php" or a trailing slash is reduced to the site root; a sub-directory install keeps its path
  const path = u.pathname.replace(/\/(rest|index\.php|admin[^/]*)(\/.*)?$/i, '').replace(/\/+$/, '');
  return `https://${host}${path}`;
}

/** an optional store view code (`/rest/<code>/V1`); without one the default store view answers (`/rest/V1`) */
export function storeCodeOf(config?: Record<string, unknown>): string | undefined {
  const c = config?.storeCode;
  if (c === undefined || c === null || c === '') return undefined;
  if (typeof c !== 'string' || !/^[a-z0-9_]{1,32}$/i.test(c)) throw new ConnectorError('auth', 'storeCode may contain only letters, digits and underscores', { code: 'invalid_config' });
  return c;
}
export const apiBase = (site: string, storeCode?: string): string => `${site}/rest/${storeCode ? `${storeCode}/` : ''}V1`;
/** the MSI source that stock is written to (a store with a single source calls it "default") */
export const sourceCodeOf = (config?: Record<string, unknown>): string => (typeof config?.sourceCode === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(config.sourceCode) ? config.sourceCode : 'default');

export type SandboxTarget = 'simulator' | 'vendor-sandbox';
export const sandboxTarget = (config?: Record<string, unknown>): SandboxTarget =>
  (config?.sandbox as { target?: SandboxTarget } | undefined)?.target === 'vendor-sandbox' ? 'vendor-sandbox' : 'simulator';

export interface Target { transport: HttpTransport; site: string; simulated: boolean }

/** `vendor-sandbox` (and live) = the seller's real Magento over HTTPS; `simulator` = the in-process sandbox */
export function selectTarget(opts: { mode?: 'live' | 'sandbox'; config?: Record<string, unknown>; site: string }, simulator: HttpTransport): Target {
  const mode = opts.mode ?? 'sandbox';
  if (mode === 'sandbox' && sandboxTarget(opts.config) === 'simulator') return { transport: simulator, site: opts.site, simulated: true };
  return { transport: new SafeFetchTransport(), site: opts.site, simulated: false };
}

export const siteOf = (credentials: Record<string, unknown>, config?: Record<string, unknown>): string => normalizeSiteUrl(credentials.siteUrl ?? config?.siteUrl);
export const targetOf = (ctx: ConnectorContext, simulator: HttpTransport): Target => selectTarget({ mode: ctx.mode, config: ctx.config, site: siteOf(ctx.credentials, ctx.config) }, simulator);
