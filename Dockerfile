# syntax=docker/dockerfile:1
FROM node:24-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js ./
COPY src ./src
COPY public ./public
COPY tests ./tests
COPY examples ./examples
COPY README.md CONTRIBUTING.md SECURITY.md ROADMAP.md ./

# Data (SQLite database and the generated master key) lives in /data.
RUN mkdir -p /data && chown -R node:node /data /app
USER node
# The app binds to 127.0.0.1 by default; inside the container it must listen on all interfaces.
ENV PORT=3001 DATA_DIR=/data HOST=0.0.0.0
VOLUME ["/data"]
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
