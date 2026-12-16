import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { NormalizedWebhook } from '@oms/marketplace-core';
import type { WcOrder, WcProduct } from './dto';
import { NOT_AN_ORDER, mapOrder, mapProductReport } from './mappers';

/**
 * WooCommerce signs every webhook delivery: base64 HMAC-SHA256 of the RAW body with the webhook's secret (here: the per-account secret
 * generated in the platform), sent in `X-WC-Webhook-Signature`. The topic (`order.created`, `product.updated`, ...) travels in `X-WC-Webhook-Topic`;
 * the body is the same JSON the REST API returns. The parser also recognises the payload by its shape (the stored event is re-parsed later
 * without headers): orders carry `line_items` + `order_key`/`number`, products `type` + `name`.
 * The ping WooCommerce sends when a webhook is saved has no signature and a form-encoded body (`webhook_id=1`): it never reaches here as JSON.
 */
export const SIGNATURE_HEADER = 'x-wc-webhook-signature';

export const sign = (secret: string, rawBody: string | Buffer): string => createHmac('sha256', secret).update(rawBody).digest('base64');

/** constant-time and never throws (hash first: equal-length strings can still encode to different byte lengths) */
const constantTimeEqual = (a: string, b: string): boolean => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

export function verifyWebhook({ headers, rawBody, secret }: { headers: Record<string, string | undefined>; rawBody: Buffer; secret: string }): boolean {
  const got = headers[SIGNATURE_HEADER];
  return Boolean(got) && constantTimeEqual(got!, sign(secret, rawBody));
}

const isOrder = (b: Record<string, unknown>): b is Record<string, unknown> & WcOrder => Array.isArray(b.line_items) && b.id !== undefined && typeof b.status === 'string';
const isProduct = (b: Record<string, unknown>): b is Record<string, unknown> & WcProduct => typeof b.name === 'string' && typeof b.type === 'string' && b.id !== undefined && !Array.isArray(b.line_items);

export function parseWebhook({ headers, body }: { headers: Record<string, string | undefined>; body: unknown }): NormalizedWebhook | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const topic = headers['x-wc-webhook-topic'];
  // a redelivery of the same change must dedupe: the key is the entity and its last change time, never the (per-attempt) delivery id
  const key = (kind: string, id: unknown, at: unknown): string => `woocommerce-${kind}-${String(id)}-${String(at ?? '')}`;

  if (isOrder(b)) {
    if (NOT_AN_ORDER.has(b.status)) return null;
    const order = mapOrder(b);
    const eventType = order.status === 'cancelled' ? 'order.cancelled' : topic === 'order.created' ? 'order.created' : 'order.updated';
    return { eventType, externalId: String(b.id), idempotencyKey: key('order', b.id, b.date_modified_gmt), payload: body, order, externalOrderId: order.externalOrderId };
  }
  if (isProduct(b)) {
    return { eventType: 'listing.status_changed', externalId: String(b.id), idempotencyKey: key('product', b.id, b.date_modified_gmt), payload: body, listing: mapProductReport(b) };
  }
  return null;
}
