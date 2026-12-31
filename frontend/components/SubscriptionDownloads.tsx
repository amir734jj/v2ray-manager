import { useState } from 'preact/hooks';
import QRCode from 'qrcode';
import lodash from 'lodash';
import { ALPN, SYNC_STATUS, TRANSPORT } from '@v2ray-manager/gateway/shared';
import { api, errorMessage } from '..';

function profileLabel(key) {
  const [protocol, transport, alpn, ...mode] = key.split('-');
  if (transport === TRANSPORT.HTTPUPGRADE) return `${protocol.toUpperCase()} / HTTPUpgrade`;
  if (transport === TRANSPORT.XHTTP && (alpn === ALPN.H2 || alpn === ALPN.H3)) {
    return `${protocol.toUpperCase()} / XHTTP (HTTP/${alpn === ALPN.H2 ? '2' : '3'}${mode.length ? `, ${lodash.join(mode, '-')}` : ''})`;
  }
  return key.toUpperCase();
}

function Download({ label, value, qr, filename, config = null, jsonUrl = '' }) {
  return (
    <div class="border rounded p-3">
      <h4 class="h6">{label}</h4>
      <input
        class="form-control font-monospace mb-2"
        aria-label={`${label} link`}
        value={value}
        readOnly
        onFocus={(event) => event.currentTarget.select()}
      />
      <img src={qr} alt={`${label} QR code`} width="192" height="192" class="d-block mb-2 mw-100" />
      <div class="d-flex flex-wrap gap-2">
        <a
          class="btn btn-sm btn-outline-primary"
          download={`${filename}.txt`}
          href={`data:text/plain;charset=utf-8,${encodeURIComponent(`${value}\n`)}`}
        >
          Download link
        </a>
        <a class="btn btn-sm btn-outline-primary" download={`${filename}-qr.png`} href={qr}>
          Download QR code
        </a>
        {config && (
          <a
            class="btn btn-sm btn-outline-primary"
            download={`${filename}.tson`}
            href={`data:application/json;charset=utf-8,${encodeURIComponent(`${JSON.stringify(config, null, 2)}\n`)}`}
          >
            Download JSON
          </a>
        )}
        {jsonUrl && (
          <a class="btn btn-sm btn-outline-primary" download="v2rayng-subscription.json" href={jsonUrl}>
            Download JSON subscription
          </a>
        )}
      </div>
    </div>
  );
}

export default function SubscriptionDownloads({ connection }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [subscriptionQr, setSubscriptionQr] = useState('');
  const [v2rayNgSubscriptionQr, setV2rayNgSubscriptionQr] = useState('');
  const [profiles, setProfiles] = useState(null);
  const [combinedConfig, setCombinedConfig] = useState(null);
  const v2rayNgSubscriptionUrl = `${connection.subscriptionUrl}/v2rayng`;

  async function load() {
    setOpen(true);
    setBusy(true);
    setError('');
    try {
      const qr = await QRCode.toDataURL(connection.subscriptionUrl, { width: 512, margin: 2 });
      const v2rayNgQr = await QRCode.toDataURL(v2rayNgSubscriptionUrl, { width: 512, margin: 2 });
      setSubscriptionQr(qr);
      setV2rayNgSubscriptionQr(v2rayNgQr);
      if (connection.enabled && connection.syncStatus === SYNC_STATUS.APPLIED) {
        const { data } = await api.get(`/api/connections/${connection.id}/profiles`);
        const links = data.profiles;
        if (
          !lodash.isArray(links) ||
          !links.length ||
          lodash.some(
            links,
            (profile) =>
              !lodash.isString(profile?.key) ||
              !lodash.isString(profile.link) ||
              !/^[a-z][a-z0-9+.-]*:\/\//i.test(profile.link),
          )
        ) {
          throw new Error('The subscription did not return valid connection links.');
        }
        const items = await Promise.all(
          lodash.map(links, async ({ key: protocol, link }) => {
            if (!data.configs?.[protocol]) throw new Error(`Missing ${protocol} JSON configuration.`);
            return {
              link,
              protocol,
              config: data.configs[protocol],
              qr: await QRCode.toDataURL(link, { width: 512, margin: 2 }),
            };
          }),
        );
        if (!data.configs?.client) throw new Error('Missing combined JSON configuration.');
        setProfiles(items);
        setCombinedConfig(data.configs.client);
      }
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="mt-2">
      {!open ? (
        <button type="button" class="btn btn-sm btn-outline-primary" onClick={load}>
          Show downloads and QR codes
        </button>
      ) : (
        <>
          <button type="button" class="btn btn-sm btn-outline-secondary" onClick={() => setOpen(false)}>
            Hide downloads
          </button>
          {busy && (
            <p class="mt-2" role="status">
              Preparing downloads...
            </p>
          )}
          {error && (
            <div class="alert alert-danger mt-2" role="alert">
              Could not prepare downloads: {error}
              <button type="button" class="btn btn-sm btn-outline-danger ms-2" onClick={load} disabled={busy}>
                Retry
              </button>
            </div>
          )}
          <div class="d-grid gap-2 mt-2">
            {subscriptionQr && (
              <Download
                label="Subscription"
                value={connection.subscriptionUrl}
                qr={subscriptionQr}
                filename="subscription"
              />
            )}
            {v2rayNgSubscriptionQr && (
              <Download
                label="v2rayNG experimental JSON subscription"
                value={v2rayNgSubscriptionUrl}
                qr={v2rayNgSubscriptionQr}
                filename="v2rayng-subscription"
                jsonUrl={v2rayNgSubscriptionUrl}
              />
            )}
            {connection.subscriptionUrl && (
              <a
                class="btn btn-sm btn-outline-secondary"
                href={`${connection.subscriptionUrl}/status`}
                target="_blank"
                rel="noopener noreferrer"
              >
                Check subscription IP limit
              </a>
            )}
            {combinedConfig && (
              <a
                class="btn btn-sm btn-outline-primary justify-self-start"
                download="client.tson"
                href={`data:application/json;charset=utf-8,${encodeURIComponent(`${JSON.stringify(combinedConfig, null, 2)}\n`)}`}
              >
                Download combined JSON
              </a>
            )}
            {lodash.map(profiles, ({ protocol, link, qr, config }) => (
              <Download
                key={protocol}
                label={profileLabel(protocol)}
                value={link}
                qr={qr}
                filename={protocol}
                config={config}
              />
            ))}
          </div>
          {!connection.enabled || connection.syncStatus !== SYNC_STATUS.APPLIED ? (
            <p class="small text-body-secondary mt-2">
              Connection links are available when the subscription is enabled and synchronized.
            </p>
          ) : (
            profiles && (
              <p class="small text-body-secondary mt-2">
                Shadowsocks WebSocket links require v2ray-plugin. Shadowsocks gRPC uses a native v2rayNG/v2rayN profile;
                other clients can use its JSON download. v2rayNG users can continue to use the existing subscription.
              </p>
            )
          )}
          {v2rayNgSubscriptionQr && (
            <p class="small text-body-secondary mt-2">
              The experimental v2rayNG JSON subscription imports full custom profiles with 60-second TCP keepalive
              settings where applicable; HTTP/3 is unchanged. It may override DNS and routing behavior and does not
              prevent Android background restrictions or guarantee call delivery.
            </p>
          )}
        </>
      )}
    </div>
  );
}
