# Harmonize in a container.
#
#   docker build -t harmonize .
#   docker run -d --name harmonize -p 127.0.0.1:4517:4517 -v harmonize-data:/data harmonize
#
# docs/HOSTING.md says how to open it to your network and how to add HTTPS.

FROM node:26-alpine

WORKDIR /app

# The one dependency first, so this layer is reused until package-lock.json changes.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# The server and the web client. There is no build step.
COPY server ./server
COPY public ./public
COPY LICENSE ./

# Everything Harmonize keeps lives in /data: the database, uploads, your own ping pictures.
RUN mkdir -p /data && chown node:node /data
VOLUME /data

# Inside a container the server listens on every address: who can reach it is decided by how
# the port is published (-p), because the container cannot see your network.
ENV NODE_ENV=production \
    DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=4517 \
    IN_CONTAINER=1

# Never as root: the image comes with an unprivileged "node" user.
USER node

# The web port, and the built in STUN server that helps calls across networks.
EXPOSE 4517/tcp 3478/udp

# Node asks the server itself, so no curl or wget is needed.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node", "server/healthcheck.js"]

CMD ["node", "server/index.js"]
