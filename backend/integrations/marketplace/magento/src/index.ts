import type { MarketplaceConnector } from '@oms/marketplace-core';
import { MagentoConnector, type MagentoOptions } from './adapter';

export { MagentoConnector, type MagentoOptions } from './adapter';
export { magentoControl, magentoSimulator, magentoWorld, createMagentoSimulator } from './simulator';
export { capabilities as magentoCapabilities, readiness as magentoReadiness, polling as magentoPolling } from './capabilities';
export { mapOrder as mapMagentoOrder, toInternalOrderStatus as toInternalMagentoStatus } from './mappers';
export { normalizeSiteUrl } from './environment';
export { isPrivateAddress } from './safe-transport';

export const createMagentoConnector = (opts?: MagentoOptions): MarketplaceConnector => new MagentoConnector(opts);
