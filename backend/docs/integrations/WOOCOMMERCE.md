# WooCommerce connector

`integrations/marketplace/woocommerce`, code `woocommerce`, category `storefront`. Works with any WordPress shop that runs the WooCommerce plugin (REST API v3).

## What a seller does (about 5 minutes)

1. WordPress admin: **WooCommerce > Settings > Advanced > REST API > Add key**.
2. Description anything, user an administrator, permissions **Read/Write**, generate.
3. Copy the **Consumer key** (`ck_...`) and **Consumer secret** (`cs_...`). The secret is shown once.
4. In the platform: Connect WooCommerce, enter the store address (`https://yourstore.com`), the key and the secret.
5. (Optional, for instant order updates) **WooCommerce > Settings > Advanced > Webhooks**: add *Order created*, *Order updated* and *Product updated*, delivery URL and secret from the account's webhook configuration in the platform. Polling every 5 minutes covers it without webhooks.

Requirements on the store: HTTPS, "Post name" permalinks (otherwise `/wp-json` does not exist), WooCommerce active.

## What it does

| Platform operation | WooCommerce REST call |
|---|---|
| Verify / account | `GET /wp-json/wc/v3/system_status` |
| Import catalogue | `GET /products` (+ `GET /products/{id}/variations` for variable products) |
| Create / update listing | `POST /products`, `PUT /products/{id}` (variations: `PUT /products/{id}/variations/{vid}`) |
| Deactivate | status `draft` (variation: `private`) |
| Push stock / price | `PUT` on the product or variation (`manage_stock`, `stock_quantity`, `regular_price`, `sale_price`) |
| Fetch orders | `GET /orders?modified_after=...` (page cursor) |
| Mark shipped | `PUT /orders/{id}` status `completed` + tracking in order meta + `POST /orders/{id}/notes` |
| Cancel | `PUT /orders/{id}` status `cancelled` + note |
| Webhooks | `X-WC-Webhook-Signature` = base64 HMAC-SHA256 of the raw body |

Auth is HTTP Basic (consumer key and secret) over HTTPS.

## Design decisions

- **One listing = one SKU.** A simple product, or one variation of a variable product. A SKU is found with `GET /products?sku=`, then through the variations of the variable products (bounded scan).
- **Price.** A selling price below the MRP becomes the *sale price* on top of the *regular price* (the MRP). Pushing a new price keeps a higher regular price as the MRP.
- **Order status.** WooCommerce has no shipment states in core: `completed` is the platform's `dispatched`; `pending`/`on-hold`/`processing` are `new`; `cancelled`/`failed` are `cancelled`; `refunded` is `returned` when the order had been completed. Carts in checkout (`checkout-draft`) are never imported. An order awaiting payment cannot be shipped.
- **Tracking.** Written to order meta (`_oms_tracking_number`, `_oms_tracking_carrier`) and as an order note; also read from the "WooCommerce Shipment Tracking" plugin when present.
- **401 is ambiguous in WooCommerce:** both a wrong key and a read-only key that tries to write. A read-only key is reported as a permanent `scope_missing`, never as an account-wide authentication failure.
- **SSRF.** The store lives on any domain, so the address is validated (https only, a real domain, no IP / localhost / internal suffix, no port or credentials), the host is resolved and refused when any address is private, and redirects are never followed (`SafeFetchTransport`).

## Status and what is not verified

`readiness.live = false`. The connector follows the public REST API documentation and is tested against the in-process simulator (`tests/connector/woocommerce.test.ts`, plus the platform connect flow in `tests/api/marketplace-hub.test.ts`). It has not yet been run against a real WooCommerce store. Points to confirm on a real store:

- whether `GET /products?sku=` also returns variations on current WooCommerce versions (the connector works either way);
- the exact shape of a variation's `name` / `global_unique_id`;
- webhook delivery and signature from a real store.

To test: create a free WooCommerce test store, create a Read/Write REST key, connect with `config.sandbox.target = "vendor-sandbox"`.
