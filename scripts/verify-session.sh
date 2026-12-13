#!/bin/bash
# [세션 공유 검증] Redis 에 저장된 세션/당직 키와 내용 조회
echo "=== Redis 세션 키 목록 ==="
docker exec pumasi-redis redis-cli KEYS 'session:*'
for k in $(docker exec pumasi-redis redis-cli KEYS 'session:*'); do
  echo "--- GET $k  (TTL: $(docker exec pumasi-redis redis-cli TTL $k)s)"
  docker exec pumasi-redis redis-cli GET "$k"
done
echo "=== 당직 상태 키 ==="
for k in $(docker exec pumasi-redis redis-cli KEYS 'duty:*'); do
  echo "--- GET $k"; docker exec pumasi-redis redis-cli GET "$k"
done
