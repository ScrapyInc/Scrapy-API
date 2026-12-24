import {
  createMarketRegistry,
  LOCAL_CATALOG_ADAPTER,
} from '../../src/contracts/markets.ts';
import type { SearchConfig } from '../../src/routes/search.ts';

export const testSearchConfig: SearchConfig = {
  markets: createMarketRegistry([
    {
      country: 'IL',
      kind: 'local',
      adapterId: LOCAL_CATALOG_ADAPTER,
      enabled: true,
      chainIds: ['carrefour'],
    },
  ]),
  chainShortlistCap: 6,
};
