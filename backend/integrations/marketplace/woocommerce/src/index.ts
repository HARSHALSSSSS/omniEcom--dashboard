import type { MarketplaceConnector } from '@oms/marketplace-core';
import { WooCommerceConnector, type WooOptions } from './adapter';

export { WooCommerceConnector, type WooOptions } from './adapter';
export { wooControl, wooSimulator, wooWorld, createWooSimulator } from './simulator';
export { capabilities as wooCapabilities, readiness as wooReadiness, polling as wooPolling } from './capabilities';
export { mapOrder as mapWooOrder, toInternalOrderStatus as toInternalWooStatus } from './mappers';
export { normalizeSiteUrl } from './environment';
export { isPrivateAddress } from './safe-transport';

export const createWooCommerceConnector = (opts?: WooOptions): MarketplaceConnector => new WooCommerceConnector(opts);
