#!/usr/bin/env bash
# Usage: smoke-server-image.sh <folder of a server archive>
# Builds the image of docker/server.Dockerfile from the archive and tries it:
# no Node inside, runs as its own user, listens on loopback only, keeps its data
# on the volume, answers its health check and stops when asked. Pushes nothing.
set -euo pipefail
cd "$(dirname "$0")/../.."
archive="$(cd "$1" && pwd)"
name="coc-server-smoke-$$"
port=4112
trap 'docker rm -f "$name" > /dev/null 2>&1 || true' EXIT

docker build -f docker/server.Dockerfile --build-context "archive=$archive" -t "$name" docker
docker run -d --name "$name" --network host -e COC_PORT=$port "$name" --host 127.0.0.1 --port $port --data-dir /data/.coc
bash scripts/ci/wait-for-health.sh "http://127.0.0.1:$port/api/health" 90 native || { docker logs "$name"; exit 1; }

docker exec "$name" sh -euc '
    if command -v node; then echo "✗ the image has a Node"; exit 1; fi
    [ "$(id -u)" = 1000 ] || { echo "✗ runs as $(id)"; exit 1; }
    [ -f /data/.coc/processes.db ] || { echo "✗ no data on /data"; exit 1; }
    coc --version
    git --version
    gh --version'
# /proc/net/tcp writes 127.0.0.1:4112 as 0100007F:1010.
docker exec "$name" grep -qi ' 0100007F:1010 ' /proc/net/tcp || { echo "✗ does not listen on 127.0.0.1:$port"; exit 1; }
if docker exec "$name" sh -c 'grep -qiE " 0+:1010 " /proc/net/tcp /proc/net/tcp6'; then
    echo "✗ listens on every address"
    exit 1
fi
for _ in $(seq 1 40); do
    health="$(docker inspect -f '{{.State.Health.Status}}' "$name")"
    [ "$health" = starting ] || break
    sleep 1
done
[ "$health" = healthy ] || { echo "✗ its own health check says $health"; exit 1; }

docker stop -t 60 "$name" > /dev/null
code="$(docker inspect -f '{{.State.ExitCode}}' "$name")"
[ "$code" = 0 ] || { echo "✗ stopped with $code"; docker logs "$name"; exit 1; }
echo "✓ the server image runs without Node"
