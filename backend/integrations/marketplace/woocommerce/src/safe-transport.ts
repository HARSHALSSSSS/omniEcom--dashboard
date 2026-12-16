import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { buildUrl, ConnectorError, type HttpRequest, type HttpResponse, type HttpTransport } from '@oms/marketplace-core';

/** loopback, private, link-local (cloud metadata), carrier-grade NAT, unique-local and multicast ranges */
export function isPrivateAddress(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^::ffff:/, '');
  if (isIP(v) === 4) {
    const [a, b] = v.split('.').map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb') || v.startsWith('ff');
}

/**
 * The network transport for a seller-supplied host. Differences from the shared FetchTransport: the host is resolved first and refused when ANY
 * address is private/internal, and redirects are never followed (a store that redirects would otherwise bounce the request, with its credentials, elsewhere).
 */
export class SafeFetchTransport implements HttpTransport {
  constructor(private readonly timeoutMs = 20_000) {}

  async send(req: HttpRequest): Promise<HttpResponse> {
    const url = buildUrl(req.url, req.url, req.query);
    const host = new URL(url).hostname;
    try {
      const addrs = await lookup(host, { all: true });
      if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) throw new ConnectorError('auth', 'The store address resolves to a private or internal network address', { code: 'invalid_site_url' });
    } catch (e) {
      if (e instanceof ConnectorError) throw e;
      throw new ConnectorError('transient', 'Could not find the store: check the address', { code: 'dns', cause: e });
    }
    const headers: Record<string, string> = { accept: 'application/json', ...req.headers };
    let body: string | undefined;
    if (req.json !== undefined) { body = JSON.stringify(req.json); headers['content-type'] ??= 'application/json'; }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? this.timeoutMs);
    try {
      const res = await fetch(url, { method: req.method, headers, body, signal: controller.signal, redirect: 'manual' });
      if (res.status >= 300 && res.status < 400) throw new ConnectorError('permanent', 'The store redirected the request. Enter the final https address of the store (for example with or without www)', { code: 'redirected' });
      const text = await res.text();
      let parsed: unknown = text;
      try { parsed = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
      return { status: res.status, headers: Object.fromEntries([...res.headers.entries()].map(([k, v]) => [k.toLowerCase(), v])), body: parsed, text };
    } catch (e) {
      if (e instanceof ConnectorError) throw e;
      const aborted = (e as { name?: string }).name === 'AbortError';
      throw new ConnectorError('transient', aborted ? 'The store did not answer in time' : 'Could not reach the store', { code: aborted ? 'timeout' : 'network', cause: e });
    } finally {
      clearTimeout(timer);
    }
  }
}
