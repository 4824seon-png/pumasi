#!/bin/bash
# TEST2323 / 축복이 테스트 데이터 적재 (9/24 ~ 현재). 빈 DB에서 실행
set -e

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
if [ -f "$ROOT_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT_DIR/.env"
  set +a
fi

DB_NAME="${DB_NAME:-pumasi}"
DB_USER="${DB_USER:-pumasi}"
: "${DB_PASSWORD:?DB_PASSWORD를 .env 또는 환경변수로 설정해 주세요.}"

python3 "$(dirname "$0")/seed-demo.py" | docker exec -i -e MYSQL_PWD="$DB_PASSWORD" pumasi-db mysql -u"$DB_USER" "$DB_NAME"
echo "적재 완료: 가족 코드 TEST2323"
