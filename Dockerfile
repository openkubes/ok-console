# syntax=docker/dockerfile:1.7

FROM --platform=${BUILDPLATFORM} node:22.22.0-alpine3.22@sha256:7aa86fa052f6e4b101557ccb56717cb4311be1334381f526fe013418fe157384 AS build

ARG VITE_CONSOLE_DATA_MODE=fixture
ARG VITE_CONSOLE_AUTH_MODE=prototype

WORKDIR /workspace
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile

COPY index.html vite.config.ts tsconfig.json tsconfig.app.json tsconfig.node.json eslint.config.js ./
COPY public ./public
COPY src ./src
COPY bff ./bff
COPY access-gateway ./access-gateway
COPY contracts ./contracts
RUN pnpm build \
    && pnpm prune --prod \
    && test -z "$(find node_modules -type f -name '*.node' -print -quit)"

# Keep Helm v4.3.3 and its client-go compatibility. Rebuild with patched Go and x/net.
FROM --platform=${BUILDPLATFORM} golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS helm
ENV GOTOOLCHAIN=local CGO_ENABLED=0
WORKDIR /src
RUN set -eu; \
    go mod download -json helm.sh/helm/v4@v4.3.3 > /tmp/helm.json; \
    grep -F '"Sum": "h1:vg9PIJylWMmDbodbGctjtV+BOwRk+wzXLcJvRvCecGA="' /tmp/helm.json; \
    cp -R /go/pkg/mod/helm.sh/helm/v4@v4.3.3/. .; \
    go get golang.org/x/net@v0.64.0; \
    go mod download
ARG TARGETARCH
RUN --mount=type=cache,target=/root/.cache/go-build \
    GOOS=linux GOARCH="${TARGETARCH}" go build -mod=readonly -trimpath \
    -ldflags="-s -w -X helm.sh/helm/v4/internal/version.version=v4.3.3 -X helm.sh/helm/v4/internal/version.gitCommit=cd79a8946f4c14b5c153fe988f14d0b2fe32f11c -X helm.sh/helm/v4/internal/version.gitTreeState=dirty" \
    -o /out/helm ./cmd/helm
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) sum=1a334325123b0c0a65407c1f42a07ed1b90f9dc14ac274b26ddf7a6cdf04c3bd ;; \
      arm64) sum=5c8f9f938806fdcd75aea1d800be8b5b571a741f4dd44fa233c396dc401ffcc9 ;; \
      *) echo "Unsupported architecture ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    echo "${sum}  /out/helm" | sha256sum -c -; \
    chmod 0555 /out/helm

# Console v1.2.4 WP03: release marker. Only the release workflow passes OK_CONSOLE_RELEASE; without it the stage
# produces an empty directory and the image is a development build. A set value must be plain MAJOR.MINOR.PATCH and
# equal package.json, or the build fails. The value reaches node as an environment variable, never as shell code.
FROM --platform=${BUILDPLATFORM} node:22.22.0-alpine3.22@sha256:7aa86fa052f6e4b101557ccb56717cb4311be1334381f526fe013418fe157384 AS release-marker
ARG OK_CONSOLE_RELEASE=
ARG VCS_REF=unknown
WORKDIR /marker
COPY package.json /tmp/package.json
RUN OK_CONSOLE_RELEASE="${OK_CONSOLE_RELEASE}" VCS_REF="${VCS_REF}" node -e ' \
      const { OK_CONSOLE_RELEASE: version, VCS_REF: revision } = process.env; \
      if (!version) process.exit(0); \
      const expected = require("/tmp/package.json").version; \
      if (!/^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/.test(version) || version !== expected) { \
        console.error(`OK_CONSOLE_RELEASE ${version} must be MAJOR.MINOR.PATCH and equal package.json ${expected}`); process.exit(1) } \
      require("fs").writeFileSync("release.json", JSON.stringify({ version, revision }) + "\n")'

FROM --platform=${TARGETPLATFORM} gcr.io/distroless/nodejs22-debian13:nonroot@sha256:985b7a195968208e02e7af9713e0941b395b71a0cc861f218991076a73a28533 AS runtime

ARG VCS_REF=unknown
ARG VITE_CONSOLE_DATA_MODE=fixture
ARG VITE_CONSOLE_AUTH_MODE=prototype
ARG OK_CONSOLE_RELEASE=
LABEL org.opencontainers.image.source="https://github.com/openkubes/ok-console" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.version="${OK_CONSOLE_RELEASE}" \
      org.opencontainers.image.title="OpenKubes Console" \
      io.openkubes.console.data-mode="${VITE_CONSOLE_DATA_MODE}" \
      io.openkubes.console.auth-mode="${VITE_CONSOLE_AUTH_MODE}"

ENV NODE_ENV=production \
    OK_CONSOLE_BFF_HOST=0.0.0.0 \
    OK_CONSOLE_BFF_PORT=8787 \
    OK_CONSOLE_HELM_BINARY=/usr/local/bin/helm

WORKDIR /app
COPY --chown=1000:1000 --from=build /workspace/package.json ./package.json
COPY --chown=1000:1000 --from=build /workspace/node_modules ./node_modules
COPY --chown=1000:1000 --from=build /workspace/bff ./bff
COPY --chown=1000:1000 --from=build /workspace/contracts/skills/v0alpha1/index.ts ./contracts/skills/v0alpha1/index.ts
COPY --chown=1000:1000 --from=build /workspace/access-gateway ./access-gateway
COPY --chown=1000:1000 --from=build /workspace/dist ./dist
COPY --from=helm /out/helm /usr/local/bin/helm
# Empty for development builds: no release.json, so the Console shows "Development build".
COPY --chown=1000:1000 --from=release-marker /marker/ ./

USER 1000:1000
EXPOSE 8787
STOPSIGNAL SIGTERM
CMD ["bff/server.mjs"]
