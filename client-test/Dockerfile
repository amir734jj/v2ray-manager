# Xray-core is the client core v2rayNG uses. 26.11.9 is the newest release that still
# accepts the v2ray-format "settings.vnext" outbounds the gateway generates; Xray 26.12+
# removed them. Keep this tag in step with the core the gateway configs are tested against.
FROM teddysun/xray:26.11.9 AS xray

FROM node:lts-alpine
RUN apk add --no-cache curl ca-certificates
COPY --from=xray /usr/bin/xray /usr/local/bin/xray

WORKDIR /app
COPY client-test/test-subscription.mjs ./
COPY client-test/server.mjs ./
RUN mkdir -p /run/subscription-tester \
    && chown node:node /app /run/subscription-tester
USER node
ENTRYPOINT ["node", "/app/test-subscription.mjs"]
