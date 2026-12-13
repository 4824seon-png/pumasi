"""
돌봄 기록 분석 엔진 (pumasi-care)

DB 조회는 main.py 가, 이 파일은 기록 목록 → 통계 계산만
모든 시각은 DB 시간(KST) 기준의 naive datetime
현재 시각(now)도 DB 의 NOW() 를 넘겨받는다. 고로 컨테이너 시간대와 무관하게 계산 기준이 하나로 유지
"""
from datetime import date, datetime, timedelta

# ---------------- 표시용 라벨 ----------------
FEED_LABEL = {"BREAST": "직수", "FORMULA": "분유", "PUMPED": "유축"}
DIAPER_LABEL = {"PEE": "오줌", "POO": "똥", "BOTH": "오줌+똥"}

# ---------------- 간격 평균에서 제외할 기준 ----------------
GAP_EXCLUDE_MIN = 12 * 60  # 12시간 넘는 간격은 기록 누락으로 보고 평균에서 제외

# ---------------- 대변 색상 판정 ----------------
# level: ok(정상) / watch(관찰) / alert(진료 권장)
STOOL_COLOR_RULE = {
    "GOLDEN": ("ok", "황금변 - 정상"),
    "BROWN": ("ok", "갈색변 - 정상"),
    "GREEN": ("watch", "녹변 - 일시적일 수 있으니 수유량·상태를 관찰하세요"),
    "WHITE": ("alert", "흰색/회색변 - 담도 이상 가능성, 소아과 진료 권장"),
    "RED": ("alert", "붉은변 - 혈변 의심, 소아과 진료 권장"),
    "BLACK": ("alert", "검은변 - 태변 시기 이후라면 소아과 진료 권장"),
}
LOOSE_ALERT_COUNT = 3  # 24시간 내 묽은 변 3회 이상 → 설사 의심



# 기본 계산 도구
def minutes_between(a: datetime, b: datetime) -> int:
    """두 시각 사이의 분 (b - a). 예: 10:00 → 11:30 = 90"""
    return int((b - a).total_seconds() // 60)


def progress(elapsed_min: int | None, target_min: int) -> dict:
    """
    마지막 기록 후 경과 시간 → 목표 간격 대비 진행률/단계
      ~75%  ok(초록)  /  75~100% watch(노랑)  /  100%~ alert(빨강)
    예: 경과 150분, 목표 180분 → ratio 0.833, watch
    """
    if elapsed_min is None:
        return {"ratio": 0, "level": "none"}
    ratio = elapsed_min / target_min if target_min else 0
    level = "ok" if ratio < 0.75 else "watch" if ratio < 1 else "alert"
    # 진행바 길이는 100% 에서 멈추도록 1 로 제한
    return {"ratio": round(min(ratio, 1), 3), "level": level}


def merge_feeds(feeds: list[dict], merge_min: int) -> list[dict]:
    """
    연속 수유 합치기: 이전 묶음의 마지막 시작 시각으로부터 merge_min 분 안에 시작한 수유는
    같은 1회로 묶는다. (예: 12:18 50ml → 12:47 30ml = 1회 80ml)
    → 횟수와 수유 텀 계산에만 사용, 총 수유량 합계에는 영향 없음
    feeds 는 started_at 오름차순이어야 한다.
    """
    groups: list[dict] = []
    for f in feeds:
        # 1. 직전 묶음의 마지막 수유와 merge_min 분 이내면 → 같은 묶음에 합침
        if groups and merge_min > 0 and minutes_between(groups[-1]["last"], f["started_at"]) <= merge_min:
            groups[-1]["last"] = f["started_at"]
            groups[-1]["ml"] += f["amount_ml"] or 0
        # 2. 아니면 → 새 묶음 시작 (start = 수유 텀 계산 기준 시각)
        else:
            groups.append({"start": f["started_at"], "last": f["started_at"], "ml": f["amount_ml"] or 0})
    return groups


def avg_gap_min(starts: list[datetime]) -> int | None:
    """
    연속된 시작 시각 사이 간격의 평균(분). 12시간 초과 간격은 누락으로 보고 제외
    예: [06:00, 09:00, 13:00] → 간격 [180, 240] → 평균 210
    """
    # 1. 이웃한 두 시각끼리 짝지어 간격 계산
    gaps = [minutes_between(a, b) for a, b in zip(starts, starts[1:])]
    # 2. 0분 이하·12시간 초과 간격 제외
    gaps = [g for g in gaps if 0 < g <= GAP_EXCLUDE_MIN]
    return round(sum(gaps) / len(gaps)) if gaps else None


def overlap_min(start: datetime, end: datetime, lo: datetime, hi: datetime) -> int:
    """
    [start,end] 구간 중 [lo,hi] 에 겹치는 분 → 자정을 넘긴 수면을 날짜별로 나눌 때 사용
    예: 수면 22:00~06:00, 하루 [00:00, 24:00) → 그날 몫 00:00~06:00 = 360분
    """
    s, e = max(start, lo), min(end, hi)
    return max(0, minutes_between(s, e))


# 대변 판정
def judge_stool(color: str | None, state: str | None) -> dict:
    """똥 기록 1건의 즉시 판정 (기록 직후 응답에 포함)"""
    # 1. 색상으로 기본 판정
    level, msg = STOOL_COLOR_RULE.get(color or "", ("watch", "색상 미선택"))
    # 2. 색은 정상인데 묽거나 단단하면 → 관찰 단계로 올림
    if state == "LOOSE" and level == "ok":
        level, msg = "watch", msg + " / 묽은 변 - 횟수를 지켜보세요"
    elif state == "HARD" and level == "ok":
        level, msg = "watch", msg + " / 단단한 변 - 변비 여부를 지켜보세요"
    return {"level": level, "message": msg}


def stool_warnings(poos_24h: list[dict]) -> list[dict]:
    """최근 24시간 똥 기록 전체를 보고 경고 목록 생성 (이상 색상 / 묽은 변 반복)"""
    warnings = []
    # 1. 진료 권장(alert) 색상이 있으면 건별 경고
    for s in poos_24h:
        level, msg = STOOL_COLOR_RULE.get(s["stool_color"] or "", ("ok", ""))
        if level == "alert":
            warnings.append({"level": "alert", "message": f"{s['started_at']:%H:%M} {msg}"})
    # 2. 묽은 변이 기준 횟수 이상이면 설사 경고
    loose = sum(1 for s in poos_24h if s["stool_state"] == "LOOSE")
    if loose >= LOOSE_ALERT_COUNT:
        warnings.append({"level": "alert", "message": f"24시간 내 묽은 변 {loose}회 - 설사·탈수 주의"})
    return warnings

# 일별 통계 (분석 탭의 데일리 카드 / 주간 막대그래프 공통)
def daily_stats(logs: list[dict], day: date, merge_min: int, now: datetime) -> dict:
    """
    하루치 통계
    logs : 해당 날짜 전후를 포함한 기록 목록 (자정을 넘긴 수면 계산 때문에 넓게 받음)
    반환 : 총 수유량, 수유 횟수(합치기 적용), 평균 수유 텀, 기저귀 횟수(오줌/똥), 평균 기저귀 텀, 총 수면
    """
    # 1. 하루 범위 [00:00, 다음날 00:00) 안에서 시작한 기록만 추림
    lo = datetime.combine(day, datetime.min.time())
    hi = lo + timedelta(days=1)
    in_day = [l for l in logs if lo <= l["started_at"] < hi]

    # 2. 수유는 시간순 정렬 후 연속 수유 합치기, 기저귀는 시간순 정렬
    feeds = sorted((l for l in in_day if l["log_type"] == "FEED"), key=lambda l: l["started_at"])
    groups = merge_feeds(feeds, merge_min)
    diapers = sorted((l for l in in_day if l["log_type"] == "DIAPER"), key=lambda l: l["started_at"])

    # 3. 수면은 그날에 겹치는 시간만 합산 (전날 밤 시작 수면도 포함되도록 logs 전체를 봄)
    sleep_min = 0
    for l in logs:
        if l["log_type"] == "SLEEP":
            end = l["ended_at"] or now  # 아직 자는 중이면 현재까지
            sleep_min += overlap_min(l["started_at"], end, lo, min(hi, now))

    # 4. 결과 (오줌+똥(BOTH)은 오줌·똥 양쪽에 1회씩 집계)
    return {
        "date": day.isoformat(),
        "hasData": bool(in_day) or sleep_min > 0,
        "feedMl": sum(f["amount_ml"] or 0 for f in feeds),
        "feedCount": len(groups),
        "feedRawCount": len(feeds),
        "avgFeedGapMin": avg_gap_min([g["start"] for g in groups]),
        "diaperCount": len(diapers),
        "peeCount": sum(1 for d in diapers if d["diaper_type"] in ("PEE", "BOTH")),
        "pooCount": sum(1 for d in diapers if d["diaper_type"] in ("POO", "BOTH")),
        "avgDiaperGapMin": avg_gap_min([d["started_at"] for d in diapers]),
        "sleepMin": sleep_min,
    }


def average_stats(days: list[dict]) -> dict:
    """
    여러 날의 일별 통계 → 일평균
    기록이 있는 날만 나눈다 (기록 안 한 날 때문에 평균이 낮아지지 않도록)
    """
    # 1. 기록이 있는 날만 사용
    valid = [d for d in days if d["hasData"]]

    # 2. 항목별 평균 (값이 없는 날(None)은 제외, 소수 첫째 자리)
    def avg(key):
        vals = [d[key] for d in valid if d[key] is not None]
        return round(sum(vals) / len(vals), 1) if vals else None

    return {
        "days": len(valid),
        "feedMl": avg("feedMl"),
        "feedCount": avg("feedCount"),
        "avgFeedGapMin": avg("avgFeedGapMin"),
        "diaperCount": avg("diaperCount"),
        "peeCount": avg("peeCount"),
        "pooCount": avg("pooCount"),
        "avgDiaperGapMin": avg("avgDiaperGapMin"),
        "sleepMin": avg("sleepMin"),
    }
