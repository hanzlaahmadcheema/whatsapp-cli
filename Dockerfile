# whatsapp-cli daemon — public API mode
#
# Node 20 slim + system libraries for headless Chromium (puppeteer, bundled
# with whatsapp-web.js). `npm ci` runs the repo's postinstall step, which
# applies the whatsapp-web.js compatibility patch, exactly like a local
# install. Puppeteer's Chromium is downloaded at build time into
# PUPPETEER_CACHE_DIR.
FROM node:20-bookworm-slim

# System libraries required by headless Chromium.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    fonts-liberation \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libcups2 \
    libdbus-1-3 \
    libexpat1 \
    libfontconfig1 \
    libgbm1 \
    libglib2.0-0 \
    libgtk-3-0 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libx11-6 \
    libxcb1 \
    libxcomposite1 \
    libxcursor1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxi6 \
    libxrandr2 \
    libxrender1 \
    libxss1 \
    libxtst6 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV PUPPETEER_CACHE_DIR=/app/.cache/puppeteer \
    WA_HOST=0.0.0.0 \
    WA_PORT=47310 \
    WA_TLS_CERT=/run/tls/wa.crt \
    WA_TLS_KEY=/run/tls/wa.key

COPY package.json package-lock.json ./
COPY scripts/ ./scripts/
# Runs the postinstall patch for whatsapp-web.js, same as a local install.
# scripts/ must be copied BEFORE npm ci: the postinstall step runs
# `node scripts/wwebjs-patch.js` (TC-15: npm ci failed with
# "Cannot find module '/app/scripts/wwebjs-patch.js'" when it was not).
RUN npm ci --omit=dev

COPY . .

# Session (.wwebjs_auth) and daemon state (.data) must survive restarts.
VOLUME ["/app/.wwebjs_auth", "/app/.data"]

EXPOSE 47310

CMD ["node", "src/daemon/index.js", "--foreground"]
