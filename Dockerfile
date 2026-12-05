# Image untuk HF Spaces (Docker SDK): berjalan sebagai uid 1000 (user `node`), port 7860.
FROM node:22-bookworm-slim

# Chromium sistem untuk render PDF; Latin Modern = tampilan ala LaTeX seperti contoh dossier.
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-lmodern fonts-liberation fonts-dejavu-core ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# /data = tempat mount Storage Bucket HF. Tanpa mount, isinya hilang saat Space restart (lihat GET /v1/storage).
RUN mkdir -p /data && chown node:node /data

ENV NODE_ENV=production \
    PORT=7860 \
    DATA_DIR=/data \
    CHROMIUM_PATH=/usr/bin/chromium \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# WORKDIR dibuat milik root; user `node` harus bisa menulis node_modules.
WORKDIR /app
RUN chown node:node /app
COPY --chown=node:node package.json package-lock.json ./
USER node
RUN npm ci --omit=dev
COPY --chown=node:node src ./src
COPY --chown=node:node docs ./docs
COPY --chown=node:node examples ./examples

EXPOSE 7860
CMD ["node", "src/server.js"]
