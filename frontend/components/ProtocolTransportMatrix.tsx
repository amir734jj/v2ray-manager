const protocols = ['VLESS', 'VMESS', 'TROJAN', 'SHADOWSOCKS'];
const transports = [
  { key: 'ws', label: 'WebSocket' },
  { key: 'grpc', label: 'gRPC' },
  { key: 'httpupgrade', label: 'HTTPUpgrade' },
  { key: 'xhttp', label: 'XHTTP' },
];

function CombinationContent({ inUse, names }) {
  if (!inUse) {
    return (
      <span class="text-body-secondary" aria-hidden="true">
        —
      </span>
    );
  }
  if (names.length > 0) {
    return (
      <div class="d-flex flex-column align-items-center gap-1 text-break">
        {names.map((name) => (
          <span key={name} class="badge text-bg-primary text-wrap">
            {name}
          </span>
        ))}
      </div>
    );
  }
  return <span class="badge text-bg-primary">Active</span>;
}

export default function ProtocolTransportMatrix({
  activeProtocolTransports = [],
  subscriptionName,
  title = 'Protocol / transport usage',
}) {
  const usersByCombination = new Map();
  for (const item of activeProtocolTransports ?? []) {
    const key = `${item.protocol}:${item.transport}`;
    const name = item.subscriptionName ?? subscriptionName;
    if (!usersByCombination.has(key)) usersByCombination.set(key, new Set());
    if (name) usersByCombination.get(key).add(name);
  }

  return (
    <section class="mt-3" aria-label={title}>
      <h3 class="h6">{title}</h3>
      <p class="small text-body-secondary">
        Subscription names identify combinations with open tunnels. A dash means no open tunnel.
      </p>
      <div class="table-responsive" tabIndex={0} role="region" aria-label={`${title} matrix`}>
        <table class="table table-bordered align-middle text-center mb-0" style={{ minWidth: '34rem' }}>
          <thead>
            <tr>
              <th scope="col" class="text-start">
                Protocol
              </th>
              {transports.map((transport) => (
                <th scope="col" key={transport.key}>
                  {transport.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {protocols.map((protocol) => (
              <tr key={protocol}>
                <th scope="row" class="text-start font-monospace">
                  {protocol}
                </th>
                {transports.map((transport) => {
                  const key = `${protocol.toLowerCase()}:${transport.key}`;
                  const names = [...(usersByCombination.get(key) ?? [])].sort((left, right) =>
                    left.localeCompare(right),
                  );
                  const inUse = names.length > 0 || usersByCombination.has(key);
                  return (
                    <td key={transport.key}>
                      <div
                        class="d-flex flex-column align-items-center justify-content-center gap-1 min-vh-0"
                        aria-label={`${protocol} / ${transport.label}: ${inUse ? `in use by ${names.join(', ') || 'this subscription'}` : 'not in use'}`}
                        title={`${protocol} / ${transport.label}: ${inUse ? `in use by ${names.join(', ') || 'this subscription'}` : 'not in use'}`}
                      >
                        <CombinationContent inUse={inUse} names={names} />
                      </div>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
