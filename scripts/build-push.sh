#!/bin/bash
# 품앗이 커스텀 이미지 5종 빌드 & Docker Hub 업로드
# 사용: ./build-push.sh          (빌드만)
#       ./build-push.sh push     (빌드 + push)
set -e

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

if [ -f "$ROOT_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT_DIR/.env"
  set +a
fi

HUB="${DOCKER_HUB_USER:-welcomejang}"
TAG="${IMAGE_TAG:-1.0}"

docker build --platform linux/amd64 -t "$HUB/pumasi-db:$TAG"    ./db
docker build --platform linux/amd64 -t "$HUB/pumasi-family:$TAG" ./family-api
docker build --platform linux/amd64 -t "$HUB/pumasi-care:$TAG"  ./care-api
docker build --platform linux/amd64 -t "$HUB/pumasi-front:$TAG" ./front
docker build --platform linux/amd64 -t "$HUB/pumasi-proxy:$TAG" ./proxy

if [ "$1" = "push" ]; then
  for img in db family care front proxy; do
    docker push "$HUB/pumasi-$img:$TAG"
  done
fi
