#!/usr/bin/env bash
set -euo pipefail

# The Nix shell, the bundler and the runtime image can hold different Bun versions, so check the image itself:
# the unit tests on its Bun, and a start of the bundle with every landscape config.
TAG="nitroso-helium-check:$$"
BUN_IMAGE="$(awk '/^FROM/ { image = $2 } END { print image }' infra/Dockerfile)"
[[ ${BUN_IMAGE} != *oven/bun:* ]] && echo "❌ no Bun image found in infra/Dockerfile (got '${BUN_IMAGE}')" >&2 && exit 1

# also on Singapore time: the seat times must not depend on the clock zone of the machine
for zone in UTC Asia/Singapore; do
  echo "🧪 Running unit tests on ${BUN_IMAGE} (${zone})..."
  docker run --rm --network none --user "$(id -u):$(id -g)" -e HOME=/tmp -e TZ="${zone}" -v "${PWD}:/app" -w /app "${BUN_IMAGE}" bun test
done

echo "🐳 Building the image..."
docker build -f infra/Dockerfile -t "${TAG}" .
trap 'docker image rm -f "${TAG}" >/dev/null' EXIT

# --help runs the whole start: config, telemetry, dependencies. It needs no network and calls nobody.
# The image holds only config.yaml; the landscape file is mounted, as in the cluster.
for config in config/app/*.config.yaml; do
  landscape="$(basename "${config}" .config.yaml)"
  echo "🚀 Starting with the ${landscape} config..."
  # helium starts without a config file it cannot read, so prove that the mount is readable
  docker run --rm --network none --user 1000:1000 -v "${PWD}/${config}:/app/${config}:ro" --entrypoint cat "${TAG}" "/app/${config}" |
    cmp - "${config}"
  output="$(docker run --rm --network none --user 1000:1000 --read-only -e LANDSCAPE="${landscape}" \
    -v "${PWD}/${config}:/app/${config}:ro" \
    "${TAG}" multi-watch --help)"
  [[ ${output} != *"--settings"* ]] && echo "❌ ${landscape}: the command did not start: ${output}" >&2 && exit 1
done
echo "✅ image works with every landscape config"
