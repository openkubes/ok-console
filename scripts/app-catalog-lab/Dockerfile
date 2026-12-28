# App Catalog M2 G3 lab only: the fixture server (Git smart HTTP, HTTPS chart repository, static OCI). Not shipped.
FROM node:22.22.0-alpine3.22@sha256:7aa86fa052f6e4b101557ccb56717cb4311be1334381f526fe013418fe157384
RUN apk add --no-cache git git-daemon
COPY server.mjs /srv/server.mjs
USER 1000:1000
ENTRYPOINT ["node", "/srv/server.mjs"]
