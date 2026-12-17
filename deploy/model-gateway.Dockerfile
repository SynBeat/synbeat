FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /opt/synbeat
RUN mkdir -p /run/synbeat
COPY deploy/model-gateway-proxy.mjs /opt/synbeat/model-gateway-proxy.mjs
COPY deploy/egress-proxy.mjs /opt/synbeat/egress-proxy.mjs
USER 65532:65532
EXPOSE 8443
ENTRYPOINT ["node", "/opt/synbeat/model-gateway-proxy.mjs"]
