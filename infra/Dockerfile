FROM mirror.gcr.io/oven/bun:1.5.0 as builder
WORKDIR /app
COPY package.json .
COPY bun.lockb .
RUN bun i --frozen-lockfile
COPY . .
# Take the CommonJS build of every package (main before module). OpenTelemetry 1.18 ships two builds, and a bundle that
# mixes them crashes at start when metrics go to otlp. scripts/ci/test-image.sh starts every landscape config.
RUN bun build ./src/index.ts --target bun --outdir ./build --main-fields=main --main-fields=module

FROM mirror.gcr.io/oven/bun:1.5.0
WORKDIR /app
COPY --from=builder /app/build/index.js /app/index.js
COPY --from=builder /app/package.json /app/package.json
COPY --from=builder /app/bun.lockb /app/bun.lockb
COPY --from=builder /app/node_modules /app/node_modules
COPY --from=builder /app/config /app/config
ENTRYPOINT ["bun", "run", "index.js"]
