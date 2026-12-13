"""
Redis 세션 검증 모듈 (pumasi-care) : 이기종 서버 간 세션 공유의 검증 역할

pumasi-family(Node.js)가 로그인 시 저장한 세션을 그대로 읽어 인증을 공유
이 서버는 로그인 기능이 없으므로 세션을 만들지 않고 GET 으로 확인만 한다.

[JSON 규약] (pumasi-family/session.js 와 동일)
  쿠키 : SESSION_ID=<uuid>
  키   : session:<uuid>
  값   : {"userId", "familyCode", "relation", "role"} JSON 문자열
"""
import json
import os

import redis
from fastapi import Cookie, HTTPException


# 세션 설정 (Node 쪽과 같은 TTL)
SESSION_TTL = int(os.getenv("SESSION_TTL", "7200"))


# Redis 연결 설정
# decode_responses=True → bytes 가 아닌 str 로 받아 바로 json.loads 가능
r = redis.Redis(
    host=os.getenv("REDIS_HOST", "pumasi-redis"),
    port=int(os.getenv("REDIS_PORT", "6379")),
    decode_responses=True,
)


def get_current_user(SESSION_ID: str | None = Cookie(default=None)) -> dict:
    """
    FastAPI 의존성(Depends)으로 사용하는 인증 함수
    - 파라미터명 SESSION_ID 가 곧 읽을 쿠키 이름 (FastAPI 가 Cookie 헤더에서 자동 추출)
    - 세션이 없으면 401 → 프론트가 로그인 화면으로 이동
    예: Cookie: SESSION_ID=284e... → {"userId":1,"familyCode":"TEST2323","relation":"엄마","role":"PRIMARY"}
    """
    # 1. 쿠키에서 세션 ID 확인
    if not SESSION_ID:
        raise HTTPException(status_code=401, detail="로그인이 필요합니다.")

    # 2. Redis 세션 조회 (Node 가 SET 한 값)
    raw = r.get(f"session:{SESSION_ID}")
    if raw is None:
        raise HTTPException(status_code=401, detail="세션이 만료되었습니다.")

    # 3. 만료 시간 연장 + JSON → dict 변환 후 반환
    r.expire(f"session:{SESSION_ID}", SESSION_TTL)
    user = json.loads(raw)
    user["sessionId"] = SESSION_ID  # whoami 증빙용
    return user
