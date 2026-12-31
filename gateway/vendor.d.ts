/* eslint-disable no-restricted-exports */
declare module 'comlink/dist/esm/node-adapter.mjs' {
  export { default } from 'comlink/dist/esm/node-adapter';
  export type { NodeEndpoint } from 'comlink/dist/esm/node-adapter';
}

declare module 'v2ray-tools' {
  import type { V2RayClientOptions, V2RayOutbound } from './services';

  export function createOutbound(options: V2RayClientOptions): V2RayOutbound;
  export function createConnectionUrl(options: V2RayClientOptions): string;
}

declare namespace Express {
  interface User {
    id: string;
    username: string;
    active: boolean;
    admin: boolean;
    createdAt: Date;
  }
}
