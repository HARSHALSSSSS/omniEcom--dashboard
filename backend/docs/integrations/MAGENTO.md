# Magento connector

`integrations/marketplace/magento`, code `magento`, category `storefront`. Works with Magento Open Source 2.x and Adobe Commerce **on-premise / Cloud (PaaS)**, through the REST API with an **integration access token**. Adobe Commerce as a Cloud Service (SaaS, Adobe IMS login) is a different auth flow and is not covered.

## What a seller does (about 5 minutes)

1. Magento admin: **System > Extensions > Integrations > Add New Integration**, name it (e.g. "Omni").
2. **API** tab: give it Catalog (Inventory > Products), Stock/Inventory, and Sales (Operations > Orders, Actions: Ship, Cancel, Comment). Save.
3. **Activate**, Allow, and copy the **Access Token**.
4. **Stores > Configuration > Services > OAuth > Consumer Settings > "Allow OAuth Access Tokens to be used as standalone Bearer tokens" = Yes** (without it the token is answered with 401).
5. In the platform: Connect Magento, enter the store address (`https://yourstore.com`) and the token.

Requirements: HTTPS, REST API reachable at `/rest/V1`. Optional `config.storeCode` (store view code, path `/rest/<code>/V1`) and `config.sourceCode` (MSI source, default `default`).

## What it does

| Platform operation | Magento REST call |
|---|---|
| Verify | `GET /V1/products?searchCriteria[pageSize]=1` and `GET /V1/orders?...` (both permissions are required at connect time) |
| Import catalogue | `GET /V1/products` with `searchCriteria` paging; `configurable` / `grouped` shells are skipped, their simple children are the listings |
| Create / update listing | `POST /V1/products`, `PUT /V1/products/{sku}` (`{product: {...}}`) |
| Deactivate | `PUT /V1/products/{sku}` with `status: 2` |
| Push stock | `POST /V1/inventory/source-items` (MSI, one batch call); stores without MSI: `PUT /V1/products/{sku}/stockItems/1` |
| Push price | `PUT /V1/products/{sku}` with `price` and the `special_price` attribute |
| Fetch orders | `GET /V1/orders` with `updated_at gt <time>`, sorted, `currentPage` paging (orders are polled: Magento has no outgoing webhooks of its own) |
| Mark shipped | `POST /V1/order/{id}/ship` with `items` and `tracks` |
| Cancel | `POST /V1/orders/{id}/cancel` and `POST /V1/orders/{id}/comments` |

Auth is `Authorization: Bearer <token>` over HTTPS.

## Design decisions

- **One listing = one SKU.** A simple product, or the simple child of a configurable product.
- **Price.** A selling price below the MRP is the *special price* on top of the *regular price* (the MRP). Pushing a price always writes `special_price` too, so an older, lower special price can never win. Special price dates are honoured when reading.
- **Order status.** Magento only calls an order `complete` once it is shipped **and** invoiced, so a cash-on-delivery order stays `pending` after it ships. The connector therefore calls an order `dispatched` when it is `complete` **or every physical line is shipped**; otherwise a shipped COD order would drift back to "new" on the next poll. `canceled` is cancelled, `closed` is returned if something had shipped (else cancelled), everything else is new.
- **Ship / cancel rules.** Not shippable: complete, canceled, closed, or waiting for payment (`pending_payment`, `payment_review`, `holded`). A `pending` order ships (that is where COD and bank-transfer orders sit). Cancel is refused for shipped or invoiced orders (that is a refund in Magento).
- **401 is ambiguous in Magento:** a wrong token and a token that lacks an ACL resource both answer 401. A message that names a `Magento_...::resource` is mapped to a permanent `scope_missing` (not a broken account); other 401s are `invalid_credentials`.
- **SSRF.** The store lives on any domain, so the address is validated (https only, a real domain, no IP / localhost / internal suffix, no port or credentials), the host is resolved and refused when any address is private, and redirects are never followed (`SafeFetchTransport`).

## Status and what is not verified

`readiness.live = false`. Tested against the in-process simulator (`tests/connector/magento.test.ts`, the platform flow in `tests/api/magento-flow.test.ts` and the connect form in `tests/api/marketplace-hub.test.ts`). It has **not** been run against a real Magento store. From Adobe's documentation the Bearer scheme, `searchCriteria` syntax and error handling were confirmed; the product, order, shipment and MSI endpoints and the order JSON shape follow the public REST reference and common usage but were not checked against a live store. To confirm on a real store:

- the order JSON fields (`items[].parent_item_id`, `qty_shipped`, `discount_amount` sign, `extension_attributes.shipping_assignments`);
- `special_price` written through `PUT /V1/products/{sku}` `custom_attributes`, and whether `/rest/V1` writes land in the right store scope (use `config.storeCode` / `all` if not);
- the MSI error texts, and `PUT /V1/products/{sku}/stockItems/1` on a store without MSI;
- the exact `comments` body Magento accepts (a refused comment never fails a cancellation).

Product images are not uploaded (Magento takes base64 uploads, not links): the listing preview warns about it.

To test: a free Magento store (or a local Docker install), an Integration with the permissions above, then connect with `config.sandbox.target = "vendor-sandbox"`.
