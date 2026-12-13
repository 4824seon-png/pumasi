#!/bin/bash
# 품앗이 컨테이너/네트워크 정리 (볼륨은 기본 유지, 'all' 인자 시 볼륨까지 삭제 = DB 초기화)
docker rm -f pumasi-proxy pumasi-front pumasi-care pumasi-family pumasi-redis pumasi-db 2>/dev/null
docker network rm pumasi-net 2>/dev/null
if [ "$1" = "all" ]; then docker volume rm pumasi-db-vol; fi
echo "정리 완료"
