FROM node:22-bookworm-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY patches ./patches
COPY packages ./packages
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @synbeat/types build \
 && pnpm --filter @synbeat/security build \
 && pnpm --filter @synbeat/harness build \
 && pnpm --filter @synbeat/runtime-executor build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
ENV HOME=/tmp/synbeat-home
ENV SYNBEAT_DSH_HOME=/tmp/synbeat-dsh-home
ENV NARB_DISABLE_NATIVE_CACHE=1
# Restore the inherited Hub ACL read mask when dsh publishes new workspace files.
ENV SYNBEAT_DSH_NEW_FILE_MODE=0640
ENV PATH=/opt/synbeat/python/bin:$PATH
ARG OPENCODE_VERSION=1.19.5
RUN npm install --global opencode-ai@${OPENCODE_VERSION} \
 && opencode --version
WORKDIR /workspace
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git python3 python3-pip python3-venv python-is-python3 \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 65532 synbeat \
 && useradd --uid 65532 --gid 65532 --no-create-home --home-dir /tmp/synbeat-home --shell /usr/sbin/nologin synbeat \
 && mkdir -p /workspace /opt/synbeat/skills /opt/synbeat/certs /tmp/synbeat-home \
 && chown -R 65532:65532 /workspace /tmp/synbeat-home
COPY deploy/runtime-python-requirements.txt /tmp/runtime-python-requirements.txt
RUN /usr/bin/python3 -m venv /opt/synbeat/python \
 && /opt/synbeat/python/bin/python -m pip install --no-cache-dir --only-binary=:all: -r /tmp/runtime-python-requirements.txt \
 && /opt/synbeat/python/bin/python -m pip check \
 && rm /tmp/runtime-python-requirements.txt
# Keep Hermes dependencies separate from document-processing Python packages.
ARG HERMES_VERSION=0.19.0
RUN /usr/bin/python3 -m venv /opt/synbeat/hermes \
 && /opt/synbeat/hermes/bin/python -m pip install --no-cache-dir "hermes-agent[acp,anthropic]==${HERMES_VERSION}" \
 && /opt/synbeat/hermes/bin/python -m pip check \
 && /opt/synbeat/hermes/bin/python -I -c "import acp, anthropic"
ENV SYNBEAT_HERMES_PYTHON=/opt/synbeat/hermes/bin/python
COPY --from=build /app /app
USER 65532:65532
ENTRYPOINT ["node", "/app/packages/runtime-executor/dist/bin.js"]
