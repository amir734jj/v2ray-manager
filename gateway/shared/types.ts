import type { Accounts, createAuth, createConnectionService, IpDetails } from '../services';

import type { createBlocklist, createResourceHistory } from '../database';

export type { Accounts, IpDetails };
export type Auth = ReturnType<typeof createAuth>;
export type ConnectionService = ReturnType<typeof createConnectionService>;
export type Blocklist = Awaited<ReturnType<typeof createBlocklist>>;
export type BlocklistControls = {
  list: () => string[];
  block: (value: unknown) => Promise<string>;
  unblock: (value: unknown) => Promise<string>;
};
export type ResourceHistory = Awaited<ReturnType<typeof createResourceHistory>>;
export type GatewayDiagnostics = () => unknown;
export type GatewayLogger = import('pino').Logger;
