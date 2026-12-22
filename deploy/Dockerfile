FROM docker.io/library/node:22-alpine3.23 AS builder
LABEL org.opencontainers.image.source="https://github.com/obatiuk/eufy-frigate-battery-bridge"
WORKDIR /app
ARG NANODET_MODEL_URL="https://github.com/RangiLyu/nanodet/releases/download/v1.0.0-alpha-1/nanodet-plus-m_416.onnx"
ARG NANODET_MODEL_SHA256="59d2f166088889c902f523bf08079391993491324f0d84847e3c4016a8f7cc3d"
ARG ORT_WEB_VERSION="1.31.1"
COPY package.json package-lock.json /app/
RUN apk add --no-cache binutils ca-certificates ffmpeg \
    && strip --strip-unneeded /usr/local/bin/node \
    && npm ci --omit=dev --no-audit --no-fund \
    && rm -rf /app/node_modules/.bin /app/node_modules/.package-lock.json \
    && find /app/node_modules -type f -name '*.md' -delete \
    && find /app/node_modules -type d -empty -delete
RUN mkdir -p /tmp/ort /app/models /app/node_modules/onnxruntime-web/dist /app/node_modules/onnxruntime-common/dist/cjs \
    && wget -q -O /app/models/nanodet-plus-m_416.onnx "${NANODET_MODEL_URL}" \
    && printf '%s  %s\n' "${NANODET_MODEL_SHA256}" /app/models/nanodet-plus-m_416.onnx | sha256sum -c - \
    && npm install --prefix /tmp/ort --no-save --omit=dev --ignore-scripts --no-audit --no-fund \
         "onnxruntime-web@${ORT_WEB_VERSION}" \
    && cp /tmp/ort/node_modules/onnxruntime-web/package.json /app/node_modules/onnxruntime-web/ \
    && cp /tmp/ort/node_modules/onnxruntime-web/dist/ort.node.min.js \
          /tmp/ort/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs \
          /tmp/ort/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm \
          /app/node_modules/onnxruntime-web/dist/ \
    && cp /tmp/ort/node_modules/onnxruntime-common/package.json /app/node_modules/onnxruntime-common/ \
    && cp /tmp/ort/node_modules/onnxruntime-common/dist/cjs/*.js \
          /tmp/ort/node_modules/onnxruntime-common/dist/cjs/package.json \
          /app/node_modules/onnxruntime-common/dist/cjs/ \
    && test "$(find /app/node_modules/onnxruntime-web /app/node_modules/onnxruntime-common -type f | wc -l)" -eq 29 \
    && rm -rf /tmp/ort
COPY src/ /app/src/
COPY test/ /app/test/
COPY deploy/ /app/deploy/
COPY scripts/test-reporter.js scripts/trace-tool.js /app/scripts/
RUN mkdir -p /app/.tmp/cache \
    && TMPDIR=/app/.tmp BRIDGE_CACHE_DIR=/app/.tmp/cache \
         node --test --test-reporter=/app/scripts/test-reporter.js \
           $(find /app/test/unit -type f -name '*.test.js' | sort) \
    && TMPDIR=/app/.tmp BRIDGE_CACHE_DIR=/app/.tmp/cache \
         node --test --test-concurrency=1 --test-reporter=/app/scripts/test-reporter.js \
           $(find /app/test/integration -type f -name '*.test.js' | sort) \
    && TMPDIR=/app/.tmp BRIDGE_CACHE_DIR=/app/.tmp/cache \
         node --test --test-reporter=/app/scripts/test-reporter.js \
           $(find /app/test/acceptance -type f -name '*.test.js' | sort) \
    && TMPDIR=/app/.tmp BRIDGE_CACHE_DIR=/app/.tmp/cache \
         node --test --test-reporter=/app/scripts/test-reporter.js \
           $(for f in /app/test/regression/*.test.js; do \
               grep -qE 'execFileSync|spawnSync|realSpawn|childProcess\.fork' "$f" || echo "$f"; \
             done) \
    && TMPDIR=/app/.tmp BRIDGE_CACHE_DIR=/app/.tmp/cache \
         node --test --test-concurrency=1 --test-reporter=/app/scripts/test-reporter.js \
           $(grep -lE 'execFileSync|spawnSync|realSpawn|childProcess\.fork' /app/test/regression/*.test.js | sort) \
    && node -e "const {OnnxWorkerSession}=require('/app/src/detection/locators/onnx-worker'); (async()=>{const s=new OnnxWorkerSession(); await s.init(); await s.infer({width:64,height:64,frame:new Uint8Array(64*64*3/2),targets:[{target:'tv',minConfidence:0.4}]}); await s.shutdown();})().catch((e)=>{console.error(e); process.exit(1);})" \
    && rm -rf /app/.tmp

FROM docker.io/library/alpine:3.23
LABEL org.opencontainers.image.source="https://github.com/obatiuk/eufy-frigate-battery-bridge" \
      org.opencontainers.image.description="Event-driven Eufy battery camera and doorbell RTSP/P2P/backfill bridge for Frigate and go2rtc" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=128" \
    MESA_SHADER_CACHE_DISABLE=true

RUN addgroup -g 1000 node \
    && adduser -u 1000 -G node -s /bin/sh -D node \
    && apk add --no-cache \
      ffmpeg \
      libstdc++ \
      mesa-va-gallium \
      tini \
      tzdata \
    && rm -rf /var/cache/apk/* \
    && mkdir -p /config/cache \
    && chown -R node:node /config

COPY --from=builder /usr/local/bin/node /usr/local/bin/node
COPY --from=builder /app/node_modules /app/node_modules
COPY --from=builder /app/models /app/models
COPY package.json /app/package.json
COPY src/ /app/

ARG BUILD_VERSION=latest
ARG GIT_COMMIT=dev
ENV BRIDGE_VERSION=${BUILD_VERSION} \
    BRIDGE_COMMIT=${GIT_COMMIT}

WORKDIR /app
USER node

EXPOSE 8080

HEALTHCHECK --interval=5s --timeout=2s --start-period=5s --retries=3 \
  CMD if [ "${BRIDGE_HTTP_PORT:-8080}" = "0" ]; then pid=$(cat "${TMPDIR:-/tmp}/eufy-bridge-ready.pid" 2>/dev/null) && [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || exit 1; else wget -q -T 2 -O- "http://127.0.0.1:${BRIDGE_HTTP_PORT:-8080}/healthz" >/dev/null || exit 1; fi

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "app.js"]
