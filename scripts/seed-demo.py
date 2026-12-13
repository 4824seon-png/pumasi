"""TEST2323 가족 / 축복이 테스트 데이터 생성 → SQL 출력 (9/24 ~ 현재)"""
import random
from datetime import datetime, timedelta, date

random.seed(2323)
FC = "TEST2323"
NOW = datetime.now().replace(second=0, microsecond=0)
START = datetime(2026, 9, 24, 6, 0)
USERS = [(1, "엄마", "PRIMARY"), (2, "아빠", "PRIMARY"), (3, "할머니·할아버지", "TEMP"), (4, "외할머니·외할아버지", "TEMP")]
UID = {r: i for i, r, _ in USERS}

out = []
q = lambda v: "NULL" if v is None else (str(v) if isinstance(v, (int, float)) else "'" + str(v).replace("'", "''") + "'")
ts = lambda d: d.strftime("%Y-%m-%d %H:%M:%S")


def writer(t: datetime) -> str:
    """시간대별 담당자: 평일 낮 = 할머니, 주말 낮 = 외할머니 가끔, 저녁~밤 = 아빠 가끔, 나머지 엄마"""
    h, wd = t.hour, t.weekday()
    r = random.random()
    if 10 <= h < 17 and wd < 5 and r < 0.45:
        return "할머니·할아버지"
    if 10 <= h < 18 and wd >= 5 and r < 0.35:
        return "외할머니·외할아버지"
    if (h >= 19 or h < 2) and r < 0.45:
        return "아빠"
    return "엄마"


def log(t, typ, end=None, **kw):
    w = kw.pop("w", None) or writer(t)
    cols = dict(family_code=FC, user_id=UID[w], writer=w, log_type=typ, started_at=ts(t), ended_at=ts(end) if end else None, **kw)
    out.append(f"INSERT INTO care_logs ({', '.join(cols)}) VALUES ({', '.join(q(v) for v in cols.values())});")


out.append("SET NAMES utf8mb4;")
for i, r, role in USERS:
    out.append(f"INSERT INTO users (id, family_code, relation, role, created_at) VALUES ({i}, '{FC}', '{r}', '{role}', '2026-09-24 08:00:00');")
out.append(f"INSERT INTO babies (family_code, name, birth_date, weight_kg) VALUES ('{FC}', '축복이', '2026-09-08', 5.62);")
out.append(f"INSERT INTO care_settings (family_code) VALUES ('{FC}');")

# ---------------- 수유 / 기저귀 / 수면 / 구토 ----------------
t = START
last_feed = None
while t < NOW - timedelta(minutes=95):
    days = (t.date() - START.date()).days
    base = 90 + days * 1.0                      # 성장에 따라 90ml → 150ml
    night = t.hour >= 22 or t.hour < 6
    ftype = random.choices(["FORMULA", "PUMPED", "BREAST"], [70, 25, 5])[0]
    ml = int(round((base + random.uniform(-20, 20)) / 10) * 10)
    if ftype == "BREAST":
        ml = int(round(ml * 0.6 / 10) * 10)
    dur = random.randint(10, 20)
    log(t, "FEED", t + timedelta(minutes=dur), feed_type=ftype, amount_ml=ml)
    last_feed = t

    if random.random() < 0.10:                  # 끊어 먹은 추가 수유 (연속 수유 합치기 대상)
        t2 = t + timedelta(minutes=random.randint(15, 25))
        log(t2, "FEED", t2 + timedelta(minutes=5), feed_type="FORMULA", amount_ml=random.choice([20, 30, 40]))

    if random.random() < 0.03:                  # 게워냄
        log(t + timedelta(minutes=random.randint(10, 30)), "VOMIT", memo="수유 후 조금 게워냄")

    if random.random() < 0.85:                  # 기저귀
        dt = t + timedelta(minutes=random.randint(5, 35))
        kind = random.choices(["PEE", "POO", "BOTH"], [70, 15, 15])[0]
        extra = {}
        if kind != "PEE":
            extra = dict(stool_color=random.choices(["GOLDEN", "BROWN", "GREEN"], [78, 12, 10])[0],
                         stool_state=random.choices(["NORMAL", "LOOSE", "HARD"], [85, 12, 3])[0])
        log(dt, "DIAPER", diaper_type=kind, **extra)

    gap = random.randint(200, 250) if night else random.randint(150, 195)
    nxt = t + timedelta(minutes=gap)
    if night or random.random() < 0.8:          # 수유 후 수면
        s = t + timedelta(minutes=dur + random.randint(10, 25))
        e = nxt - timedelta(minutes=random.randint(5, 20))
        if e > s + timedelta(minutes=20) and e < NOW:
            log(s, "SLEEP", e)
    t = nxt

# ---------------- 영양제 / 목욕 ----------------
d = START.date()
while d <= NOW.date():
    med = datetime.combine(d, datetime.min.time()) + timedelta(hours=10, minutes=random.randint(0, 40))
    if med < NOW and random.random() < 0.9:
        log(med, "MED", memo="비타민D 1방울")
    bath = datetime.combine(d, datetime.min.time()) + timedelta(hours=19, minutes=random.randint(0, 50))
    if bath < NOW and random.random() < 0.55:
        log(bath, "BATH", w=random.choice(["엄마", "아빠"]))
    d += timedelta(days=1)

# ---------------- 교대 이력 (최근 7일) ----------------
d = NOW.date() - timedelta(days=7)
prev = None
while d <= NOW.date():
    plan = [(9, "할머니·할아버지" if d.weekday() < 5 else "외할머니·외할아버지"), (17, "엄마"), (22, "아빠"), (3, "엄마")]
    for h, who in sorted(plan):
        at = datetime.combine(d, datetime.min.time()) + timedelta(hours=h, minutes=random.randint(0, 20))
        if at >= NOW or who == prev:
            continue
        pending = random.choice([0, 0, 1, 2])
        out.append(f"INSERT INTO shift_logs (family_code, from_user_id, to_user_id, pending_tasks, created_at) VALUES "
                   f"('{FC}', {q(UID.get(prev))}, {UID[who]}, {pending}, '{ts(at)}');")
        prev = who
    d += timedelta(days=1)
# 현재 담당 = 엄마 (시연 시작 상태)
if prev != "엄마":
    at = NOW - timedelta(minutes=40)
    out.append(f"INSERT INTO shift_logs (family_code, from_user_id, to_user_id, pending_tasks, created_at) VALUES "
               f"('{FC}', {UID[prev]}, 1, 1, '{ts(at)}');")
    prev_rel = prev
else:
    prev_rel = "할머니·할아버지"

# ---------------- 인계 메모 / 할 일 ----------------
n1 = NOW - timedelta(hours=5, minutes=10)
n2 = NOW - timedelta(minutes=40)
out.append(f"INSERT INTO handover_notes (family_code, kind, writer, content, created_at) VALUES ('{FC}', 'NOTE', '엄마', '이번 주 금요일 오전 10시 2개월 예방접종 (소아과 예약 완료)', '{ts(n1)}');")
out.append(f"INSERT INTO handover_notes (family_code, kind, writer, to_relation, content, created_at) VALUES ('{FC}', 'HANDOVER', '{prev_rel}', '엄마', '마지막 분유 잘 먹고 트림까지 했어요. 기저귀 크림 거의 다 썼어요.', '{ts(n2)}');")
out.append(f"INSERT INTO handover_tasks (family_code, title, is_done, created_by, done_by, created_at, done_at) VALUES "
           f"('{FC}', '분유포트 보온 세팅', 1, 1, 3, '{ts(NOW - timedelta(hours=6))}', '{ts(NOW - timedelta(hours=4))}');")
out.append(f"INSERT INTO handover_tasks (family_code, title, created_by, created_at) VALUES ('{FC}', '젖병 세척·소독', 3, '{ts(NOW - timedelta(hours=1))}');")
out.append(f"INSERT INTO handover_tasks (family_code, title, created_by, created_at) VALUES ('{FC}', '기저귀 크림 사오기', 1, '{ts(NOW - timedelta(minutes=35))}');")

print("\n".join(out))
