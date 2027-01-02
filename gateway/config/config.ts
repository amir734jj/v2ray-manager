import lodash from 'lodash';
// Imported directly: the ./index.ts barrel is this module's parent, and this module reads
// `staticConfig` at load time, before the barrel has evaluated static.ts.
import { staticConfig } from './static.ts';

const gatewayPortDefaults = staticConfig.gateway.ports;

export type GatewayPortName = keyof typeof gatewayPortDefaults;

export function parsePort(value: string | number | undefined, name: string): number {
  const port = Number(value);
  if (!lodash.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be a valid TCP port`);
  }
  return port;
}

export function readGatewayPort(name: GatewayPortName): number {
  return parsePort(process.env[name] ?? gatewayPortDefaults[name], name);
}
