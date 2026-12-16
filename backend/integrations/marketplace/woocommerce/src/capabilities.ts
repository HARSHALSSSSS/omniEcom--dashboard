import { NO_CAPABILITIES, type ConnectorCapabilities, type ConnectorReadiness, type PollingStrategy } from '@oms/marketplace-core';

export const capabilities: ConnectorCapabilities = {
  ...NO_CAPABILITIES,
  // the seller creates a REST API key (consumer key + secret) in WooCommerce and pastes it: nothing to refresh, revoking the key in WooCommerce cuts access
  auth: { type: 'basic', refreshable: false, redirectFlow: false },
  account: { fetchProfile: true },
  catalog: { import: true },
  // a store has no category tree or marketplace review: products go live as soon as they are published
  listings: { create: true, update: true, deactivate: true, fetch: true, requiresCategoryMapping: false, categorySearch: false, statusLookup: true },
  // stock lives on the product (or variation): one call per SKU
  inventory: { push: true, pull: true, batch: false },
  pricing: { push: true, pull: false },
  // order webhooks are pushed; polling stays on as the safety net. "Completed" (with tracking in an order note and order meta) is the only status the seller sets.
  orders: { fetch: true, webhook: true, acknowledge: false, updateStatus: true, cancel: true, maxLookbackDays: 60 },
  returns: { fetch: false, webhook: false },
  shipping: { createShipment: false, generateLabel: false, marketplaceManagedLogistics: false, manifest: false },
  // WooCommerce has no API rate limit of its own: the seller's hosting decides, and shared hosting is slow, so stay gentle
  limits: { requestsPerSecond: 2, burst: 5, maxBatchSize: 1 },
};

export const readiness: ConnectorReadiness = {
  sandbox: true,
  live: false,
  notes:
    'Follows the public WooCommerce REST API (v3) for products, variations, orders, order notes and webhooks, but has only been exercised against the in-process simulator. ' +
    'Live use needs a pass against a real WooCommerce store (set config.sandbox.target to "vendor-sandbox" with a store you own) before readiness.live can be set. The store must use HTTPS and "Post name" permalinks.',
};

export const polling: PollingStrategy = {
  orders: { intervalSeconds: 300, lookbackMinutes: 24 * 60, overlapMinutes: 10 },
  listingStatus: { intervalSeconds: 900 },
};
