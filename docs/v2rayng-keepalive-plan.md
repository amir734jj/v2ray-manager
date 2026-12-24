# v2rayNG idle-connection investigation and pilot

## Goal

Investigate missed WhatsApp calls after an Android phone has been idle for
10–60 minutes. Pilot transport-specific keepalive settings for v2rayNG without
changing existing subscriptions or assuming keepalive is the root cause.

The proposed pilot uses 60 seconds where a supported, compatible setting can
be verified. This is a test value, not a guarantee of delivery. Android
background restrictions, WhatsApp or push notification settings, network
changes, application-level timeouts, and intermediaries may also be involved.

## Implementation status

The opt-in JSON subscription is implemented at
`/subscriptions/:token/v2rayng`; the existing link endpoint and its
User-Agent-specific response are unchanged. It reuses the subscription token
authorization path and emits one full custom config per generated protocol and
enabled transport profile, with readable remarks and no combined duplicate.
TCP keepalive fields are added only to the experimental JSON output: both
60-second values on TCP transports, and no TCP socket options on XHTTP/HTTP/3.
The UI exposes its URL, QR code, and JSON download as experimental.

This is code/schema validation, not a compatibility or effectiveness claim.
The pilot has not been validated on a deployed client-core matrix or a real
Android device. Device import/runtime, VPN routing, DNS, battery, and idle-call
tests remain required before recommending or enabling it broadly.

## Current behavior

- `gateway/proxy/subscriptions.ts` serves `/subscriptions/:token`, selecting a
  v2rayNG-specific link representation by User-Agent.
- `gateway/services/connections.ts` generates a Base64-encoded list of share
  links. The existing response must remain unchanged.
- `generator/connections.ts` generates WebSocket, gRPC, HTTPUpgrade, and XHTTP
  profiles. XHTTP has HTTP/2 and HTTP/3 variants and three modes.
- Current generated client configs do not explicitly set the proposed TCP
  keepalive. This does **not** mean the core or OS has no default keepalive.
- Recent v2rayNG source accepts a raw JSON array of full custom configs from a
  subscription, as well as a single custom config. Its importer checks for
  `inbounds`, `outbounds`, and `routing`; its custom-config path stores the raw
  config. See the pinned
  [subscription importer](https://github.com/2dust/v2rayNG/blob/8633817184b866300884336bdbcd065d1135ccd4/V2rayNG/app/src/main/java/com/v2ray/ang/handler/AngConfigManager.kt)
  and [custom-config runtime](https://github.com/2dust/v2rayNG/blob/8633817184b866300884336bdbcd065d1135ccd4/V2rayNG/app/src/main/java/com/v2ray/ang/core/CoreConfigManager.kt).
  Verify behavior against the actual installed versions before rollout.

## Implementation plan

1. **Establish compatibility and baseline.**
   - Record the affected v2rayNG version, selected core and version, profile
     protocol/transport/mode, Android version, network, and approximate idle
     duration. Do not collect subscription URLs, credentials, or personal
     message contents.
   - Verify which settings each supported core version actually parses and
     applies, including defaults and units. Do not assume latest Xray behavior
     applies to older v2rayNG or v2fly releases.
   - Test an unmodified profile with the screen off. Determine whether the
     VPN service remains running, whether other apps can reach the internet,
     and whether WhatsApp calls and notifications arrive. Record whether
     Android battery restrictions or network changes affect the result.
2. **Add an opt-in JSON subscription.**
   - Expose a distinct, clearly labeled v2rayNG JSON subscription URL using
     the existing subscription token and authorization flow. Preserve the
     existing link-based URL and response exactly; do not silently switch
     response formats based on User-Agent.
   - Produce a raw JSON array of full configs, one per enabled protocol and
     transport profile. Reuse the existing credential, public host, transport
     generation, synchronization and availability checks. Avoid including the
     combined standalone `client` config as an extra duplicate profile.
   - Give each custom config a stable, readable `remarks` identifying protocol,
     transport, HTTP version, and XHTTP mode. Verify the supported schema
     against the target client versions.
   - Expose the opt-in URL and QR code alongside existing downloads, clearly
     labeled experimental. It is a bearer secret: retain existing access
     controls and revocation semantics; do not log tokens or configurations,
     cache responses, or expose them to third parties.
   - Check the route and reverse-proxy configuration, including public
     hostname, content type, cache rules, paused/deleted/reset token behavior,
     and existing subscription status URL handling. Do not break other clients.
3. **Configure per-transport keepalive for the pilot.**
   - WebSocket and HTTPUpgrade: investigate client-side TCP socket options
     `streamSettings.sockopt.tcpKeepAliveIdle` and `tcpKeepAliveInterval`.
     Pilot `60` seconds for each only after confirming the deployed core
     supports their semantics. These are TCP probes, not WebSocket ping frames.
   - gRPC and XHTTP over HTTP/2: evaluate the same TCP options plus the
     relevant core's HTTP/2 or gRPC keepalive settings. Check server and
     intermediary compatibility and avoid excessive HTTP/2 pings.
   - XHTTP over HTTP/3: TCP options do not control the QUIC/UDP connection.
     Verify the core-version-specific QUIC and XHTTP keepalive configuration,
     default, allowed range, and actual effective period before selecting the
     pilot setting. Compare with existing defaults; do not blindly add a
     potentially redundant or unsupported field.
   - Verify all three XHTTP modes independently. A transport-level ping or TCP
     probe may only maintain one connection leg and may not count as activity
     for an upstream proxy or for WhatsApp. For TCP keepalive, the interval
     controls retries after unanswered probes, not necessarily a periodic
     application heartbeat.
   - Do not claim that probes prevent Android from suspending apps or preserve
     every nested connection. Explicitly document battery and bandwidth costs.
4. **Validate custom-profile behavior.**
   - Verify that v2rayNG imports every JSON array entry, displays distinct
     names, retains the intended outbound settings after refresh, and connects.
   - Custom profiles can bypass or change app-generated DNS, routing, VPN/TUN,
     per-app routing, and other settings. Test the actual supported v2rayNG
     VPN modes; do not assume the existing SOCKS-only standalone configs are
     sufficient for Android. Adapt or scope the pilot only after verifying
     intended behavior, without silently changing users' routing or DNS.
   - Verify all enabled protocol/transport combinations, including disabled
     hosts and Shadowsocks, with the appropriate server/core versions. Check
     that resetting credentials or replacing the token immediately invalidates
     the old pilot subscription and that pause/resume behaves consistently.

## Tests and acceptance

- Add focused automated tests using the repository's available test tooling;
  inspect current tooling first and do not assume a test runner exists. Test
  raw JSON array shape, unique remarks, correct credentials and hosts, enabled
  profile coverage, transport-specific options and omission where inapplicable,
  and subscription authorization/revocation. Use synthetic credentials.
- Regression-test the existing subscription response and client-specific link
  behavior; verify no keepalive settings accidentally change existing links or
  standalone configs unless deliberately scoped and documented.
- Run generator and gateway type checks and the frontend build if its UI
  changes. Validate generated JSON with the actual supported Xray/v2fly core
  versions; a parser accepting an unknown field is not proof it is applied.
- On a real Android device, compare an unmodified profile and pilot profiles
  over both Wi-Fi and mobile data, with screen off for at least 10 minutes,
  60 minutes, and overnight where practical. Include network transitions.
  Record WhatsApp call/notification success, other app connectivity, VPN
  status, reconnect behavior, and battery impact. Repeat enough trials to
  distinguish intermittent failures; do not claim success from one call.
- Where feasible, verify probe or HTTP/2/QUIC ping behavior on the relevant
  connection leg without capturing or storing private traffic contents.
  Explicitly report any testing that cannot be performed.
- Roll out only after compatibility and device results are satisfactory.
  Otherwise keep the pilot opt-in, document the failure, and preserve the
  existing subscription as the rollback path.

## References

- [Xray XHTTP dialer and keepalive behavior](https://github.com/XTLS/Xray-core/blob/main/transport/internet/splithttp/dialer.go)
- [Xray transport and socket settings](https://github.com/XTLS/Xray-docs-next/blob/main/docs/en/config/transport.md)
- [v2fly TCP socket options](https://github.com/v2fly/v2ray-core/blob/master/transport/internet/sockopt_linux.go)
