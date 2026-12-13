"""
MySQL 연결 모듈 (pumasi-care)
- PyMySQL(순수 Python 드라이버) 사용 → slim 이미지에서 C 컴파일 의존성 없이 설치
- 요청마다 연결을 열고 닫는 단순 구조 (트래픽이 작은 과제 규모에 적합, 커넥션 누수 위험 없음)
- 날짜/시간 계산은 모두 MySQL(NOW, CURDATE)에서 수행
  → DB 시간대(+09:00) 하나만 기준이 되므로 컨테이너별 시간대 차이로 "오늘" 기준이 어긋나지 않음
"""
import os
import time
from contextlib import contextmanager

import pymysql
from pymysql.cursors import DictCursor

# DB 접속 설정 (docker run -e 로 주입)
DB_CONFIG = dict(
    host=os.getenv("DB_HOST", "pumasi-db"),  # 컨테이너명 = 호스트명 (pumasi-net 내장 DNS)
    port=int(os.getenv("DB_PORT", "3306")),
    user=os.getenv("DB_USER", "pumasi"),
    password=os.getenv("DB_PASSWORD", ""),
    database=os.getenv("DB_NAME", "pumasi"),
    charset="utf8mb4",
    cursorclass=DictCursor,  # 결과를 dict 로 받아 그대로 JSON 응답
    autocommit=True,
)


# DB 연결 함수
@contextmanager
def get_conn():
    """with get_conn() as cur: 형태로 사용. 블록이 끝나면 연결을 자동으로 닫는다."""
    conn = pymysql.connect(**DB_CONFIG)
    try:
        with conn.cursor() as cur:
            yield cur
    finally:
        conn.close()


# DB 준비 대기 함수
def wait_for_db(retries: int = 30, delay: float = 2.0) -> None:
    """DB 컨테이너 초기화(최초 10~20초)가 끝날 때까지 재시도"""
    for i in range(1, retries + 1):
        try:
            with get_conn() as cur:
                cur.execute("SELECT 1")
            print(f"[db] MySQL 연결 성공 ({i}회차)", flush=True)
            return
        except Exception as e:  # 연결 거부/인증 준비 전 등
            print(f"[db] MySQL 대기 중... ({i}/{retries}) {e}", flush=True)
            time.sleep(delay)
    raise RuntimeError("MySQL 연결 실패")
