# Zen Voice in Docker (alternative to the systemd setup).
#   docker build -t zen-tts .
#   docker run -d --name zen-tts --restart unless-stopped -p 127.0.0.1:5055:5055 -v zen-cache:/app/data/cache zen-tts
# Needs glibc (Debian/Ubuntu base), not Alpine, for onnxruntime.
FROM node:22-bookworm-slim

ARG ZEN_MODEL=fp32
ENV NODE_ENV=production HOST=0.0.0.0 PORT=5055 ZEN_MODEL=${ZEN_MODEL} ONNXRUNTIME_NODE_INSTALL=skip ORT_DISABLE_TELEMETRY=1

WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts ./scripts
# prune keeps only this platform's onnxruntime build (~250 MB smaller)
RUN npm ci --omit=dev && npm run prune && npm cache clean --force

RUN node scripts/download-models.mjs ${ZEN_MODEL}

COPY src ./src
COPY public ./public
COPY data/hinglish.json ./data/hinglish.json
RUN mkdir -p data/cache && chown -R node:node data

USER node
EXPOSE 5055
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD node -e "fetch('http://127.0.0.1:5055/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]
