"""
pumasi-care : 돌봄 기록 · 분석 엔진 API (Python FastAPI)

요청 경로: 브라우저 → pumasi-proxy(/api/care/*) → 서버(:8000/*)
  프록시가 "/api/care" 접두어를 제거해 전달

인증: 자체 로그인 없음. pumasi-family(Node.js)가 발급한 Redis 세션을
      session.get_current_user 의존성으로 검증한다 → 이기종 서버 간 세션 공유.

데이터: care_logs, care_settings 테이블만 사용 (users 는 pumasi-family 소유 → 조회하지 않음)
        기록자 이름은 기록 시점에 세션의 relation 을 care_logs.writer 에 복사
        → 두 서버가 DB 테이블로 엮이지 않고, 서버 간 공유는 오직 Redis 세션으로만 이루어짐

엔드포인트
  GET  /whoami             1. 세션 공유 증빙
  POST /logs               2. 기록 추가 (수유/기저귀/목욕/영양제/구토, 지난 시각 입력 가능)
  POST /sleep/toggle       3. 수면 시작 ↔ 종료 원터치
  DELETE /logs/{id}        4. 기록 삭제 (되돌리기)
  GET  /dashboard          5. 대시보드: 수유/기저귀 경과 + 진행바, 수면 타이머, 기타 기록, 대변 경고
  GET  /logs               6. 기록 탭: 날짜별 그룹 + 일별 요약
  GET  /analysis/daily     7. 데일리 요약 6종 + 주간평균 대비
  GET  /analysis/weekly    8. 7일 일별 추이 + 주간 평균 + 지난주 대비
  GET/PUT /settings        9. 가족별 목표 간격 / 연속 수유 합치기
"""
import time
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from pydantic import BaseModel, Field

import analysis as A
from db import get_conn, wait_for_db
from session import get_current_user, r as redis_client

LOG_TYPES = ("FEED", "DIAPER", "SLEEP", "BATH", "MED", "VOMIT")
DEFAULT_SETTINGS = {"feed_interval_min": 180, "diaper_interval_min": 120, "feed_merge_min": 30}



# 서버 기동 준비
@asynccontextmanager
async def lifespan(app: FastAPI):
    """기동 시 Redis/MySQL 준비를 기다린 뒤 요청을 받는다 (Node 서버와 동일한 정책)"""
    # 1. Redis 응답 대기 (최대 30회, 2초 간격)
    for i in range(1, 31):
        try:
            redis_client.ping()
            print("[redis] 연결 성공", flush=True)
            break
        except Exception as e:
            print(f"[redis] 대기 중... ({i}/30) {e}", flush=True)
            time.sleep(2)
    # 2. MySQL 응답 대기
    wait_for_db()
    yield


app = FastAPI(title="pumasi-care", lifespan=lifespan)



# 응답 헤더 미들웨어
@app.middleware("http")
async def served_by(request: Request, call_next):
    """모든 응답에 처리 서버 표시 → 브라우저에서 응답 컨테이너 확인 (세션 공유 증빙)"""
    response = await call_next(request)
    response.headers["X-Served-By"] = "pumasi-care"
    return response


# 공통 헬퍼
def db_now(cur) -> datetime:
    """현재 시각은 항상 DB 의 NOW() → 모든 계산이 DB 시간(KST) 하나를 기준으로 함"""
    cur.execute("SELECT NOW() AS now")
    return cur.fetchone()["now"]


def get_settings(cur, family_code: str) -> dict:
    """가족 설정 조회. 없으면 기본값으로 생성"""
    # INSERT IGNORE: 이미 있으면 무시 → 처음 조회하는 가족도 항상 1행 보장
    cur.execute("INSERT IGNORE INTO care_settings (family_code) VALUES (%s)", (family_code,))
    cur.execute(
        "SELECT feed_interval_min, diaper_interval_min, feed_merge_min FROM care_settings WHERE family_code=%s",
        (family_code,),
    )
    return cur.fetchone() or dict(DEFAULT_SETTINGS)


def fetch_logs(cur, family_code: str, since: datetime, until: datetime) -> list[dict]:
    """기간 [since, until) 에 시작한 기록 (시작 시각 오름차순)"""
    cur.execute(
        "SELECT * FROM care_logs WHERE family_code=%s AND started_at >= %s AND started_at < %s "
        " ORDER BY started_at, id",
        (family_code, since, until),
    )
    return cur.fetchall()


def fmt_dur(minutes: int | None) -> str | None:
    """분 → 표시 문자열. 예: 95 → "1시간 35분", 40 → "40분" """
    if minutes is None:
        return None
    h, m = divmod(int(minutes), 60)
    return f"{h}시간 {m}분" if h else f"{m}분"


def describe(log: dict) -> str:
    """
    기록 1건의 한 줄 설명 (대시보드/기록 탭 공통)
    예: 수유 → "분유 120ml · 15분", 기저귀 → "오줌+똥 · 녹변·묽음", 수면 → "2시간 10분" / "자는 중"
    """
    t = log["log_type"]
    if t == "FEED":
        s = f"{A.FEED_LABEL[log['feed_type']]} {log['amount_ml'] or 0}ml"
        if log["ended_at"]:
            s += f" · {A.minutes_between(log['started_at'], log['ended_at'])}분"
        return s
    if t == "DIAPER":
        s = A.DIAPER_LABEL[log["diaper_type"]]
        if log["diaper_type"] in ("POO", "BOTH") and log["stool_color"]:
            # 판정 문구 "녹변 - 일시적일 수..." 에서 앞의 색 이름만 사용
            s += f" · {A.STOOL_COLOR_RULE[log['stool_color']][1].split(' - ')[0]}"
            s += {"LOOSE": "·묽음", "HARD": "·단단함"}.get(log["stool_state"], "")
        return s
    if t == "SLEEP":
        return f"{fmt_dur(A.minutes_between(log['started_at'], log['ended_at']))}" if log["ended_at"] else "자는 중"
    return log["memo"] or ""



# 요청 바디 모델 (pydantic 이 타입/범위 자동 검증 → 422)
class LogIn(BaseModel):
    logType: Literal["FEED", "DIAPER", "SLEEP", "BATH", "MED", "VOMIT"]
    at: datetime | None = None                  # 기록 시각 (생략 = 지금). 지난 시간 입력용
    feedType: Literal["BREAST", "FORMULA", "PUMPED"] | None = None
    amountMl: int | None = Field(default=None, ge=0, le=500)
    durationMin: int | None = Field(default=None, ge=0, le=180)  # 수유 소요 시간
    endAt: datetime | None = None               # 지난 수면 기록의 종료 시각
    diaperType: Literal["PEE", "POO", "BOTH"] | None = None
    stoolColor: Literal["GOLDEN", "BROWN", "GREEN", "WHITE", "RED", "BLACK"] | None = None
    stoolState: Literal["NORMAL", "LOOSE", "HARD"] | None = None
    memo: str | None = Field(default=None, max_length=200)


class SettingsIn(BaseModel):
    feedIntervalMin: int = Field(ge=60, le=480)    # 수유 간격 목표 (1~8시간)
    diaperIntervalMin: int = Field(ge=30, le=480)  # 기저귀 간격 목표
    feedMergeMin: int = Field(ge=0, le=90)         # 연속 수유 합치기 (0 = 사용 안 함)


# 헬스 체크 (컨테이너 기동 확인용)
@app.get("/health")
def health():
    return {"status": "ok", "server": "pumasi-care"}



# 1. 세션 공유 확인 API
# URL: GET /api/care/whoami

@app.get("/whoami")
def whoami(user: dict = Depends(get_current_user)):
    """Node 가 저장한 세션을 Python 이 Redis 에서 읽은 결과를 그대로 반환 (세션 공유 증빙)"""
    return {"server": "pumasi-care (FastAPI)", "sessionFromRedis": user}



# 2. 돌봄 기록 추가 API
# URL: POST /api/care/logs

@app.post("/logs", status_code=201)
def add_log(body: LogIn, user: dict = Depends(get_current_user)):
    """
    돌봄 기록 1건 추가
    - 가족 코드/기록자는 세션에서 가져옴 → 클라이언트가 다른 가족으로 기록 불가
    - 종류별 필수값 검증, 미래 시각 금지
    - 똥 기록이면 즉시 건강 판정 결과를 함께 반환
    예: {"logType":"FEED","feedType":"FORMULA","amountMl":120} → 분유 120ml 1건
    """
    # 1. 세션에서 가족 코드·사용자 확인
    fc, uid = user["familyCode"], user["userId"]
    with get_conn() as cur:
        # 2. 기록 시각 정리
        #    지난 시각 입력은 분 단위로 정리, 시간대 정보는 제거(DB 시간 KST 기준 naive 로 통일)
        now = db_now(cur)
        at = body.at.replace(second=0, microsecond=0, tzinfo=None) if body.at else now
        if body.endAt:
            body.endAt = body.endAt.replace(second=0, microsecond=0, tzinfo=None)
        # 기기 시계 오차를 고려해 5분까지는 허용
        if at > now + timedelta(minutes=5):
            raise HTTPException(400, "미래 시각으로는 기록할 수 없어요.")

        # 3. 공통 컬럼 구성 → 아래에서 종류별 컬럼을 추가한 뒤 한 번에 INSERT
        #    (family_code / user_id / writer 는 모두 세션 값 → 요청 바디로 위조 불가)
        cols = {"family_code": fc, "user_id": uid, "writer": user["relation"],
                "log_type": body.logType, "started_at": at, "memo": body.memo}
        judge = None

        # 4. 종류별 필수값 검증 + 컬럼 추가
        if body.logType == "FEED":
            if not body.feedType or body.amountMl is None:
                raise HTTPException(400, "수유 종류와 양을 입력해 주세요.")
            cols.update(feed_type=body.feedType, amount_ml=body.amountMl)
            if body.durationMin:  # 수유 소요 시간 → 종료 시각으로 저장 (기록 탭에 "11:02 – 11:19" 표시)
                cols["ended_at"] = at + timedelta(minutes=body.durationMin)

        elif body.logType == "DIAPER":
            if not body.diaperType:
                raise HTTPException(400, "기저귀 종류를 선택해 주세요.")
            cols["diaper_type"] = body.diaperType
            if body.diaperType in ("POO", "BOTH"):  # 똥이 포함된 경우에만 색·상태 저장 + 건강 판정
                color, state = body.stoolColor or "GOLDEN", body.stoolState or "NORMAL"
                cols.update(stool_color=color, stool_state=state)
                judge = A.judge_stool(color, state)

        elif body.logType == "SLEEP":
            if body.endAt:  # 지난 수면을 시작~종료로 입력
                if body.endAt <= at:
                    raise HTTPException(400, "종료 시각이 시작보다 늦어야 해요.")
                cols["ended_at"] = body.endAt
            else:           # 종료 없이 = 지금 자기 시작. "자는 중"은 가족당 1건만 허용
                cur.execute("SELECT id FROM care_logs WHERE family_code=%s AND log_type='SLEEP' AND ended_at IS NULL", (fc,))
                if cur.fetchone():
                    raise HTTPException(409, "이미 자는 중으로 기록되어 있어요.")

        # 5. DB 저장
        #    컬럼명은 코드에서 정한 고정 키, 값은 %s 바인딩 → SQL 인젝션 없음
        keys = ", ".join(cols)
        marks = ", ".join(["%s"] * len(cols))
        cur.execute(f"INSERT INTO care_logs ({keys}) VALUES ({marks})", tuple(cols.values()))
        new_id = cur.lastrowid  # 프론트의 [되돌리기] 버튼이 이 id 로 삭제

    # 6. 결과 반환 (똥 기록이면 judge 에 판정 결과)
    label = {"FEED": "수유", "DIAPER": "기저귀", "SLEEP": "수면", "BATH": "목욕", "MED": "영양제", "VOMIT": "구토"}
    return {"id": new_id, "message": f"{label[body.logType]} {at:%H:%M} 기록 완료", "judge": judge}



# 3. 수면 시작/종료 API
# URL: POST /api/care/sleep/toggle

@app.post("/sleep/toggle")
def toggle_sleep(user: dict = Depends(get_current_user)):
    """수면 원터치: 자는 중이면 종료(ended_at=NOW), 아니면 지금부터 수면 시작"""
    fc = user["familyCode"]
    with get_conn() as cur:
        # 1. 종료되지 않은 수면(ended_at IS NULL) 조회
        cur.execute(
            "SELECT id, started_at FROM care_logs WHERE family_code=%s AND log_type='SLEEP' AND ended_at IS NULL "
            " ORDER BY started_at DESC LIMIT 1",
            (fc,),
        )
        open_sleep = cur.fetchone()
        # 2-1. 자는 중이면 → 지금 시각으로 종료
        if open_sleep:
            cur.execute("UPDATE care_logs SET ended_at = NOW() WHERE id=%s", (open_sleep["id"],))
            mins = A.minutes_between(open_sleep["started_at"], db_now(cur))
            return {"sleeping": False, "message": f"기상! {fmt_dur(mins)} 잤어요."}
        # 2-2. 깨어 있으면 → 새 수면 시작 (started_at 기본값 = 지금)
        cur.execute(
            "INSERT INTO care_logs (family_code, user_id, writer, log_type) VALUES (%s,%s,%s,'SLEEP')",
            (fc, user["userId"], user["relation"]),
        )
        return {"sleeping": True, "message": "수면 시작"}



# 4. 기록 삭제 API (되돌리기 포함)
# URL: DELETE /api/care/logs/{id}

@app.delete("/logs/{log_id}")
def delete_log(log_id: int, user: dict = Depends(get_current_user)):
    """기록 삭제 (family_code 조건으로 같은 가족 기록만)"""
    with get_conn() as cur:
        n = cur.execute("DELETE FROM care_logs WHERE id=%s AND family_code=%s", (log_id, user["familyCode"]))
    if n == 0:
        raise HTTPException(404, "기록이 없습니다.")
    return {"message": "삭제 완료"}



# 5. 대시보드 API
# URL: GET /api/care/dashboard

@app.get("/dashboard")
def dashboard(user: dict = Depends(get_current_user)):
    """
    대시보드 한 번에 조회
    - 수유/기저귀: 마지막 기록, 경과 초, 목표 간격 대비 진행률(ok/watch/alert)
    - 수면: 자는 중이면 잠든 시각, 아니면 마지막 기상
    - 목욕/영양제/구토: 마지막 기록 경과
    - 최근 24시간 대변 경고, 오늘 요약
    elapsedSec 를 내려주면 프론트가 1초마다 더해 실시간 타이머로 표시한다.
    """
    fc = user["familyCode"]
    with get_conn() as cur:
        # 1. 기준 시각과 가족 설정(목표 간격)
        now = db_now(cur)
        st = get_settings(cur, fc)

        # 2. 종류별 "가장 최근 1건" → 큰 카드/기타 카드의 경과 시간 계산 기준
        def last_of(log_type: str):
            cur.execute(
                "SELECT * FROM care_logs WHERE family_code=%s AND log_type=%s "
                " ORDER BY started_at DESC, id DESC LIMIT 1",
                (fc, log_type),
            )
            return cur.fetchone()

        lasts = {t: last_of(t) for t in LOG_TYPES}
        # 3. 최근 24시간 똥 기록 → 이상 징후 경고 판단용
        cur.execute(
            "SELECT stool_color, stool_state, started_at FROM care_logs WHERE family_code=%s AND log_type='DIAPER' "
            " AND diaper_type IN ('POO','BOTH') AND started_at >= NOW() - INTERVAL 24 HOUR",
            (fc,),
        )
        poos = cur.fetchall()
        # 4. 오늘 요약용. 전날 밤에 시작해 자정을 넘긴 수면을 포함하려고 어제 0시부터 조회
        today_logs = fetch_logs(cur, fc, datetime.combine(now.date(), datetime.min.time()) - timedelta(days=1),
                                now + timedelta(minutes=5))

    # 5. 카드 1장의 응답 형태: 마지막 기록 설명 + 경과 초 + 목표 간격 대비 진행률(진행바 색)
    def card(log, target_min):
        if not log:
            return {"exists": False, **A.progress(None, target_min), "targetMin": target_min}
        elapsed = int((now - log["started_at"]).total_seconds())
        return {
            "exists": True,
            "time": f"{log['started_at']:%H:%M}",
            "date": f"{log['started_at']:%m월 %d일}",
            "detail": describe(log),
            "writer": log["writer"],
            "elapsedSec": elapsed,
            "targetMin": target_min,
            **A.progress(elapsed // 60, target_min),
        }

    # 6. 수면 카드: ended_at 이 비어 있으면 자는 중
    sleep = lasts["SLEEP"]
    sleeping = bool(sleep and sleep["ended_at"] is None)
    sleep_card = {
        "sleeping": sleeping,
        "exists": bool(sleep),
        # 자는 중: 잠든 지 경과 / 깨어 있음: 마지막 기상 후 경과
        "elapsedSec": int((now - (sleep["started_at"] if sleeping else sleep["ended_at"])).total_seconds()) if sleep else None,
        "time": (f"{sleep['started_at']:%H:%M}" if sleeping else f"{sleep['ended_at']:%H:%M}") if sleep else None,
    }

    # 7. 결과 반환 (기타 카드는 목표 간격이 없으므로 target 0)
    return {
        "now": f"{now:%Y-%m-%d %H:%M:%S}",
        "feed": card(lasts["FEED"], st["feed_interval_min"]),
        "diaper": card(lasts["DIAPER"], st["diaper_interval_min"]),
        "sleep": sleep_card,
        "others": {t: card(lasts[t], 0) for t in ("BATH", "MED", "VOMIT")},
        "stoolWarnings": A.stool_warnings(poos),
        "today": A.daily_stats(today_logs, now.date(), st["feed_merge_min"], now),
    }



# 6. 기록 목록 API (기록 탭)
# URL: GET /api/care/logs?days=7&type=ALL

@app.get("/logs")
def list_logs(
    days: int = Query(default=7, ge=1, le=31),
    type: Literal["ALL", "FEED", "DIAPER", "SLEEP", "BATH", "MED", "VOMIT"] = "ALL",
    user: dict = Depends(get_current_user),
):
    """
    최근 N일 기록을 날짜별로 묶어 반환 (최신 날짜/최신 기록 먼저) + 날짜별 건수·수유량 요약
    예: [{"date":"2026-11-23","count":7,"feedMl":400,"items":[...]}, {"date":"2026-11-22",...}]
    """
    fc = user["familyCode"]
    # 1. 오늘 포함 N일치 기록 조회
    with get_conn() as cur:
        now = db_now(cur)
        since = datetime.combine(now.date() - timedelta(days=days - 1), datetime.min.time())
        logs = fetch_logs(cur, fc, since, now + timedelta(minutes=5))

    # 2. 종류 필터
    if type != "ALL":
        logs = [l for l in logs if l["log_type"] == type]

    # 3. 날짜별 묶기 (dict 는 넣은 순서 유지 → 최신 날짜가 앞)
    grouped: dict[str, dict] = {}
    for l in reversed(logs):  # 최신순
        d = l["started_at"].date()
        g = grouped.setdefault(d.isoformat(), {"date": d.isoformat(), "count": 0, "feedMl": 0, "items": []})
        g["count"] += 1
        if l["log_type"] == "FEED":
            g["feedMl"] += l["amount_ml"] or 0
        g["items"].append({
            "id": l["id"],
            "logType": l["log_type"],
            "start": f"{l['started_at']:%H:%M}",
            "end": f"{l['ended_at']:%H:%M}" if l["ended_at"] else None,
            "detail": describe(l),
            # 똥 기록은 판정 단계(ok/watch/alert)를 내려 이상 징후를 색으로 표시
            "level": A.judge_stool(l["stool_color"], l["stool_state"])["level"] if l["stool_color"] else None,
            "writer": l["writer"],
        })
    return list(grouped.values())



# 7. 데일리 분석 API
# URL: GET /api/care/analysis/daily?day=2026-11-23

@app.get("/analysis/daily")
def analysis_daily(day: date | None = None, user: dict = Depends(get_current_user)):
    """
    데일리 요약 6종 (총 수유량, 수유 횟수, 평균 수유 텀, 기저귀 횟수, 평균 기저귀 텀, 총 수면)
    + "주간평균 대비" = 이 날짜를 포함한 최근 7일 일평균과의 차이
    """
    fc = user["familyCode"]
    with get_conn() as cur:
        now = db_now(cur)
        st = get_settings(cur, fc)
        # 1. 미래 날짜 요청은 오늘로 제한
        day = min(day or now.date(), now.date())
        # 2. 7일 + 전날 수면(자정 넘김) 계산을 위해 8일 전부터 조회
        logs = fetch_logs(cur, fc, datetime.combine(day - timedelta(days=7), datetime.min.time()),
                          datetime.combine(day + timedelta(days=1), datetime.min.time()))

    # 3. 해당 날짜 통계 + 최근 7일 평균 (analysis.py)
    m = st["feed_merge_min"]
    today = A.daily_stats(logs, day, m, now)
    week = A.average_stats([A.daily_stats(logs, day - timedelta(days=i), m, now) for i in range(7)])
    return {"day": today, "weekAvg": week, "isToday": day == now.date(), "settings": st}



# 8. 주간 분석 API
# URL: GET /api/care/analysis/weekly?end=2026-11-23

@app.get("/analysis/weekly")
def analysis_weekly(end: date | None = None, user: dict = Depends(get_current_user)):
    """end 날짜까지 7일의 일별 추이 + 주간 평균 + 그 전 7일(지난주) 평균"""
    fc = user["familyCode"]
    with get_conn() as cur:
        now = db_now(cur)
        st = get_settings(cur, fc)
        # 1. 끝 날짜 확정 (미래면 오늘)
        end = min(end or now.date(), now.date())
        # 2. 이번 주 7일 + 지난주 7일 + 자정 넘긴 수면 1일 = 15일치 조회
        logs = fetch_logs(cur, fc, datetime.combine(end - timedelta(days=14), datetime.min.time()),
                          datetime.combine(end + timedelta(days=1), datetime.min.time()))

    # 3. 날짜 오름차순(그래프 왼쪽→오른쪽)으로 일별 통계 계산
    m = st["feed_merge_min"]
    this_week = [A.daily_stats(logs, end - timedelta(days=i), m, now) for i in range(6, -1, -1)]
    last_week = [A.daily_stats(logs, end - timedelta(days=i), m, now) for i in range(13, 6, -1)]
    # 4. 결과 반환
    return {
        "start": this_week[0]["date"],
        "end": end.isoformat(),
        "isCurrent": end == now.date(),
        "days": this_week,
        "avg": A.average_stats(this_week),
        "lastWeekAvg": A.average_stats(last_week),
    }



# 9. 가족 설정 API
# URL: GET /api/care/settings   |   PUT /api/care/settings (주양육자만)

@app.get("/settings")
def read_settings(user: dict = Depends(get_current_user)):
    """가족 설정 조회 (DB 컬럼명 → 프론트용 camelCase)"""
    with get_conn() as cur:
        st = get_settings(cur, user["familyCode"])
    return {"feedIntervalMin": st["feed_interval_min"], "diaperIntervalMin": st["diaper_interval_min"],
            "feedMergeMin": st["feed_merge_min"]}


@app.put("/settings")
def save_settings(body: SettingsIn, user: dict = Depends(get_current_user)):
    """
    가족 단위 설정 → 같은 가족 모든 구성원의 진행바/분석 기준이 함께 바뀜
    권한: 주양육자만. role 은 Node 가 Redis 세션에 넣은 값을 그대로 사용 (세션 공유로 권한까지 공유)
    """
    # 1. 권한 확인
    if user.get("role") != "PRIMARY":
        raise HTTPException(403, "설정 변경은 주양육자(엄마·아빠)만 할 수 있어요.")
    with get_conn() as cur:
        # 2. 설정 행이 없으면 먼저 생성
        get_settings(cur, user["familyCode"])
        # 3. 저장
        cur.execute(
            "UPDATE care_settings SET feed_interval_min=%s, diaper_interval_min=%s, feed_merge_min=%s "
            " WHERE family_code=%s",
            (body.feedIntervalMin, body.diaperIntervalMin, body.feedMergeMin, user["familyCode"]),
        )
    return {"message": "설정 저장 완료"}
