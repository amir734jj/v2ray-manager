import lodash from 'lodash';

const gatewayPortDefaults = {
  GATEWAY_PORT: 53217,
  GATEWAY_GRPC_PORT: 53222,
  GATEWAY_HTTPUPGRADE_PORT: 53231,
  GATEWAY_XHTTP_PORT: 53233,
};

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
