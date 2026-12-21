const gatewayPortDefaults = {
  GATEWAY_PORT: 53217,
  GATEWAY_GRPC_PORT: 53222,
  GATEWAY_HTTPUPGRADE_PORT: 53231,
  GATEWAY_XHTTP_PORT: 53233,
};

export function parsePort(value, name) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be a valid TCP port`);
  }
  return port;
}

export function readGatewayPort(name) {
  return parsePort(process.env[name] ?? gatewayPortDefaults[name], name);
}
