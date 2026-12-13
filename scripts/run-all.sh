#!/bin/bash
# 품앗이 전체 기동 (docker compose 미사용 - 순서대로 docker run)
# 순서: network → volume → db → redis → family → care → front → proxy
set -e

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
if [ -f "$ROOT_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT_DIR/.env"
  set +a
fi

HUB="${DOCKER_HUB_USER:-welcomejang}"
TAG="${IMAGE_TAG:-1.0}"
HTTP_PORT="${HTTP_PORT:-80}"
DB_NAME="${DB_NAME:-pumasi}"
DB_USER="${DB_USER:-pumasi}"
: "${MYSQL_ROOT_PASSWORD:?MYSQL_ROOT_PASSWORD를 .env 또는 환경변수로 설정해 주세요.}"
: "${DB_PASSWORD:?DB_PASSWORD를 .env 또는 환경변수로 설정해 주세요.}"

docker network create pumasi-net
docker volume create pumasi-db-vol

docker run -d --name pumasi-db --network pumasi-net \
  -e MYSQL_ROOT_PASSWORD="$MYSQL_ROOT_PASSWORD" -e MYSQL_DATABASE="$DB_NAME" \
  -e MYSQL_USER="$DB_USER" -e MYSQL_PASSWORD="$DB_PASSWORD" \
  -v pumasi-db-vol:/var/lib/mysql \
  "$HUB/pumasi-db:$TAG"

docker run -d --name pumasi-redis --network pumasi-net redis:latest

docker run -d --name pumasi-family --network pumasi-net \
  -e DB_HOST=pumasi-db -e DB_USER="$DB_USER" -e DB_PASSWORD="$DB_PASSWORD" -e DB_NAME="$DB_NAME" \
  -e REDIS_HOST=pumasi-redis \
  "$HUB/pumasi-family:$TAG"

docker run -d --name pumasi-care --network pumasi-net \
  -e DB_HOST=pumasi-db -e DB_USER="$DB_USER" -e DB_PASSWORD="$DB_PASSWORD" -e DB_NAME="$DB_NAME" \
  -e REDIS_HOST=pumasi-redis \
  "$HUB/pumasi-care:$TAG"

docker run -d --name pumasi-front --network pumasi-net "$HUB/pumasi-front:$TAG"

docker run -d --name pumasi-proxy --network pumasi-net -p "$HTTP_PORT:80" "$HUB/pumasi-proxy:$TAG"

docker ps
