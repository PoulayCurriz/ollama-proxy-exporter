FROM node:lts-alpine

WORKDIR /app
COPY exporter.js .

# Run as the non-root user provided by the base image
USER node

EXPOSE 9200

ENV PORT=9200 \
    OLLAMA_URL=http://ollama:11434

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/healthz || exit 1

CMD ["node", "exporter.js"]
