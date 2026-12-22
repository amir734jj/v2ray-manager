const protocols = ['VLESS', 'VMESS', 'TROJAN', 'SHADOWSOCKS'];
const transports = [
  { key: 'ws', label: 'WebSocket' },
  { key: 'grpc', label: 'gRPC' },
  { key: 'httpupgrade', label: 'HTTPUpgrade' },
  { key: 'xhttp', label: 'XHTTP' },
];

export default function ProtocolTransportMatrix({ activeProtocolTransports = [], title = 'Protocol / transport usage' }) {
  const active = new Set((activeProtocolTransports ?? []).map(item =>
    `${item.protocol}:${item.transport}`));

  return <section class="mt-3" aria-label={title}>
    <h3 class="h6">{title}</h3>
    <p class="small text-body-secondary">Filled boxes show protocol and transport combinations with open tunnels.</p>
    <div class="table-responsive" tabIndex={0} role="region" aria-label={`${title} matrix`}>
      <table class="table table-bordered align-middle text-center mb-0" style={{ minWidth: '34rem' }}>
        <thead>
          <tr>
            <th scope="col" class="text-start">Protocol</th>
            {transports.map(transport => <th scope="col" key={transport.key}>{transport.label}</th>)}
          </tr>
        </thead>
        <tbody>
          {protocols.map(protocol => <tr key={protocol}>
            <th scope="row" class="text-start font-monospace">{protocol}</th>
            {transports.map(transport => {
              const inUse = active.has(`${protocol.toLowerCase()}:${transport.key}`);
              return <td key={transport.key}>
                <span
                  class={`d-inline-block border rounded ${inUse ? 'bg-primary border-primary' : 'bg-body border-secondary'}`}
                  style={{ width: '1.25rem', height: '1.25rem', opacity: inUse ? 1 : 0.35 }}
                  role="img"
                  aria-label={`${protocol} / ${transport.label}: ${inUse ? 'in use' : 'not in use'}`}
                  title={`${protocol} / ${transport.label}: ${inUse ? 'in use' : 'not in use'}`} />
              </td>;
            })}
          </tr>)}
        </tbody>
      </table>
    </div>
  </section>;
}
