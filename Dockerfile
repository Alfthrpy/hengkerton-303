# Versi image harus sama dengan playwright-core di package.json (1.63.0).
FROM mcr.microsoft.com/playwright:v1.63.0-noble

# Latin Modern = tampilan ala LaTeX seperti contoh dossier; fallback ke Liberation.
RUN apt-get update \
 && apt-get install -y --no-install-recommends fonts-lmodern fonts-liberation \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci --omit=dev
COPY src ./src
COPY examples ./examples

ENV NODE_ENV=production PORT=3000
EXPOSE 3000
USER pwuser
CMD ["node", "src/server.js"]
