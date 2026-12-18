import { NO_CAPABILITIES, type ConnectorCapabilities, type ConnectorReadiness, type PollingStrategy } from '@oms/marketplace-core';

export const capabilities: ConnectorCapabilities = {
  ...NO_CAPABILITIES,
  // the seller creates an Integration in the Magento admin and pastes its access token: nothing to refresh, deactivating the integration cuts access
  auth: { type: 'api_key', refreshable: false, redirectFlow: false },
  account: { fetchProfile: true },
  catalog: { import: true },
  // a store has no category tree or marketplace review: products go live as soon as they are enabled
  listings: { create: true, update: true, deactivate: true, fetch: true, requiresCategoryMapping: false, categorySearch: false, statusLookup: true },
  // stock goes to the MSI source in one batch call (single-stock stores: one call per SKU)
  inventory: { push: true, pull: true, batch: true },
  pricing: { push: true, pull: false },
  // Magento has no outgoing webhooks of its own (Adobe I/O Events is a separate service), so orders are polled; shipping creates a shipment with its tracking number
  orders: { fetch: true, webhook: false, acknowledge: false, updateStatus: true, cancel: true, maxLookbackDays: 60 },
  returns: { fetch: false, webhook: false },
  shipping: { createShipment: false, generateLabel: false, marketplaceManagedLogistics: false, manifest: false },
  // Magento has no API rate limit of its own: the seller's hosting decides, so stay gentle
  limits: { requestsPerSecond: 3, burst: 5, maxBatchSize: 50 },
};

export const readiness: ConnectorReadiness = {
  sandbox: true,
  live: false,
  notes:
    'Follows the public Magento 2 / Adobe Commerce (PaaS) REST API (integration access token as Bearer, products, MSI source items, orders, shipments) but has only been exercised against the in-process simulator. ' +
    'Live use needs a pass against a real Magento store (set config.sandbox.target to "vendor-sandbox" with a store you own) before readiness.live can be set. The store must use HTTPS, and Stores > Configuration > Services > OAuth must allow integration access tokens as standalone Bearer tokens. Adobe Commerce as a Cloud Service (Adobe IMS) is not covered.',
};

export const polling: PollingStrategy = {
  orders: { intervalSeconds: 300, lookbackMinutes: 24 * 60, overlapMinutes: 10 },
  listingStatus: { intervalSeconds: 900 },
};
