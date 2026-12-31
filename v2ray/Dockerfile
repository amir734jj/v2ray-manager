FROM node:lts-bookworm-slim AS server-config
WORKDIR /build
COPY v2ray/package.json ./
RUN npm install --no-audit --no-fund
COPY gateway/config/static.yaml ./static.yaml
COPY v2ray/templates/server.template.json ./server.template.json
COPY v2ray/render-server-config.mjs ./render-server-config.mjs
RUN node render-server-config.mjs

FROM v2fly/v2fly-core
RUN apk add --no-cache nodejs
COPY --from=server-config /build/server.json /etc/v2ray/server.json
COPY v2ray/custom-dns.cjs /etc/v2ray/custom-dns.cjs
COPY v2ray/healthcheck.sh /etc/v2ray/healthcheck.sh
COPY v2ray/entrypoint.sh /etc/v2ray/entrypoint.sh
ENTRYPOINT ["/bin/sh", "/etc/v2ray/entrypoint.sh"]