# 품앗이 (Pumasi)

> 신생아 돌봄 인수인계 및 시계열 돌봄 데이터 분석을 지원하는 이기종 마이크로서비스(MSA) 웹 애플리케이션

주양육자(엄마·아빠)와 일시양육자(조부모·친척 등)가 하나의 **가족 코드**로 연결되어 수유·기저귀·수면 기록을 공유하고, 교대 시점의 담당자·남은 할 일·인계 메모를 한 화면에서 주고받을 수 있도록 설계했다.

- **개발 형태**: 1인 풀스택 (아키텍처·백엔드·데이터 분석 엔진·컨테이너 인프라)
- **Docker Hub**: https://hub.docker.com/u/welcomejang
- **구현 시연 영상**: [Google Drive](https://drive.google.com/file/d/1s60fVgrAhq0QwXU-ODhmUiZuYNJHPM_F/view?usp=sharing)

---

## 시스템 아키텍처

단일 외부 진입점(`pumasi-proxy:80`) 뒤로 프론트엔드와 이기종 백엔드 2종(Node.js Express, Python FastAPI), Redis, MySQL 총 6개 컨테이너를 `pumasi-net` 브리지 네트워크로 구성했다.

```mermaid
flowchart LR
    Client["Browser (Client)"] --> Proxy["pumasi-proxy (Nginx :80)"]
    Proxy -- "/" --> Front["pumasi-front (HTML/CSS/jQuery)"]
    Proxy -- "/api/family/*" --> Family["pumasi-family (Node.js Express :3000)"]
    Proxy -- "/api/care/*" --> Care["pumasi-care (Python FastAPI :8000)"]

    Family -- "SET / GET / DEL session, duty" --> Redis["pumasi-redis (Redis :6379)"]
    Care -- "GET / EXPIRE session" --> Redis

    Family -- "users, babies, handover_*, shift_logs" --> DB["pumasi-db (MySQL 8.0 :3306)"]
    Care -- "care_logs, care_settings" --> DB
```

| 컨테이너 | 베이스 이미지 | 포트 (외부:내부) | 역할 |
| :--- | :--- | :--- | :--- |
| `pumasi-proxy` | `nginx:latest` | `80:80` | 유일한 외부 진입점, 경로 기반 리버스 프록시 및 동적 DNS 조회 |
| `pumasi-front` | `nginx:latest` | `- : 80` | 정적 웹 프론트엔드 (HTML5, CSS3, jQuery 3.7.1 내장) |
| `pumasi-family` | `node:20-slim` | `- : 3000` | 가족 입장·세션 발급, 담당자 교대, 인계 메모·할 일, 아기 정보 API |
| `pumasi-care` | `python:3.11-slim` | `- : 8000` | Redis 세션 검증, 돌봄 기록 CRUD, 대시보드·시계열 분석 엔진 API |
| `pumasi-redis` | `redis:latest` | `- : 6379` | 이기종 서버 간 세션 공유(`session:<uuid>`) 및 실시간 담당자(`duty:<familyCode>`) |
| `pumasi-db` | `mysql:8.0` | `- : 3306` | 영속 데이터 저장 (`init.sql` 내장, `pumasi-db-vol` 볼륨 마운트, KST 고정) |

---

## 핵심 설계 및 구현 포인트

### 1. 이기종 서버(Node.js ↔ Python) 간 Redis 세션 및 권한 공유
- **문제**: `express-session`은 쿠키 서명과 자체 직렬화 포맷을 사용해 Python(FastAPI) 서버에서 세션을 직접 해석할 수 없다.
- **해결**:
  - `family-api/session.js`(발급/삭제)와 `care-api/session.py`(검증)가 공유하는 순수 JSON 세션 규약을 직접 설계했다.
  - 쿠키: `SESSION_ID=<uuid>; Path=/; HttpOnly; SameSite=Lax; Max-Age=7200`
  - Redis 키/값: `session:<uuid>` → `{"userId", "familyCode", "relation", "role"}` (요청마다 `EXPIRE` 연장하는 슬라이딩 만료)
- **단일 출처 & RBAC**: Nginx 단일 진입점으로 동일 출처(Same-Origin)를 확보해 CORS 없이 `/api/family`와 `/api/care` 양쪽에 쿠키를 전달하며, 세션의 `role`(`PRIMARY` / `TEMP`)을 기반으로 두 서버가 동일한 권한 검증(설정 변경 403 제한)을 수행한다.
- **검증 수단**: 모든 응답에 `X-Served-By` 헤더를 부여하고 `GET /api/care/whoami`로 Express가 발급한 세션을 FastAPI가 Redis에서 읽는 동작을 확인할 수 있다.

### 2. 서비스별 테이블 소유권 분리 & 캐시 복구 패턴
- **Table Ownership 분리**: `family-api`는 5개 테이블(`users`, `babies`, `handover_notes`, `handover_tasks`, `shift_logs`), `care-api`는 2개 테이블(`care_logs`, `care_settings`)만 접근한다. `care_logs.writer`에 기록 시점 세션의 `relation`을 비정규화 저장해 `care-api`가 `users` 테이블을 조인하지 않도록 서비스 결합도를 낮췄다.
- **실시간 상태(Redis) + 영속 이력(MySQL) 이원화**: 현재 담당자는 조회 빈도가 높아 Redis(`duty:<familyCode>`)에 캐싱하고, 교대 시점의 미완료 할 일 수(`pending_tasks`) 스냅샷과 함께 `shift_logs`에 영속 기록한다. Redis 재시작 등으로 캐시가 유실되면 `shift_logs` 마지막 이력으로 자동 복구한다.
- **복합 인덱스**: `care_logs`에 `(family_code, started_at)`, `(family_code, log_type, started_at)` 복합 인덱스를 구성해 대시보드 최신 기록 조회와 기간별 시계열 조회를 지원한다.

### 3. 도메인 특성을 반영한 시계열 돌봄 데이터 분석 엔진 (`care-api/analysis.py`)
DB 조회 계층(`care-api/main.py`)과 순수 계산 계층(`care-api/analysis.py`)을 분리하고, 실제 육아 데이터의 노이즈와 경계 조건을 반영했다.

| 분석 기능 | 반영한 데이터 특성 | 구현 요약 |
| :--- | :--- | :--- |
| **연속 수유 병합** (`merge_feeds`) | 짧은 간격으로 나눠 먹은 수유가 별도 횟수로 잡혀 텀이 왜곡됨 | 직전 묶음 마지막 시각 기준 `feed_merge_min`(기본 30분) 이내 수유를 1회로 병합(총량 보존) |
| **이상치 간격 제외** (`avg_gap_min`) | 기록 누락 구간이 평균 간격을 과도하게 끌어올림 | 12시간 초과 간격(`GAP_EXCLUDE_MIN`)을 누락으로 간주해 평균 계산에서 제외 |
| **자정 경계 수면 분할** (`overlap_min`) | 전날 밤 시작해 자정을 넘긴 수면이 한 날짜에 몰림 | 구간 교집합(`[start, end] ∩ [lo, hi]`)으로 날짜별 수면 시간 정확히 분배 |
| **결측일 제외 평균** (`average_stats`) | 미기록일이 주간/전주 대비 평균을 낮춤 | `hasData=True`인 날만 분모에 포함해 일평균 산출 |
| **대변 이상 징후 룰 엔진** (`stool_warnings`) | 단건 색상 이상 및 반복 설사 조기 감지 필요 | 단건 색상·상태 판정(`ok`/`watch`/`alert`) + 최근 24시간 묽은 변 3회 이상 시 경고 |

### 4. 분산 컨테이너 환경 트러블슈팅 및 운영 내성
- **타임존 단일화**: `db/Dockerfile`에서 MySQL 시간대를 KST(`+09:00`)로 고정하고, 모든 경과 시간·D+일수·일별 통계 기준을 DB의 `NOW()`/`CURDATE()`로 통일해 컨테이너 간 시간대 불일치를 방지했다.
- **기동 순서 내성**: MySQL 최초 초기화(10~20초) 동안 두 API 서버가 2초 간격 최대 30회 재연결 대기(`wait_for_db`)하며, Nginx는 `resolver 127.0.0.11 valid=10s` 변수 업스트림으로 요청 시점에 DNS를 조회한다.
- **MySQL 8 인증 캐시 이슈 해결**: `care-api/requirements.txt`에 `cryptography`를 명시해 DB 재시작 직후 `caching_sha256_password` RSA 키 교환 실패 문제를 해결했다.

---

## API 요약

| 서버 (접두어) | 주요 엔드포인트 | 기능 |
| :--- | :--- | :--- |
| `pumasi-family` (`/api/family`) | `POST /enter`, `POST /logout`, `GET /me`, `GET /members` | 가족 코드+관계 입장(자동 등록), 세션 발급/삭제, 구성원 조회 |
| `pumasi-family` (`/api/family`) | `GET/PUT /baby`, `GET /duty`, `POST /duty/handover`, `GET /duty/logs` | 아기 정보(D+일수), 현재 담당자, 교대 인수인계 및 이력 |
| `pumasi-family` (`/api/family`) | `GET/POST/DELETE /notes`, `GET/POST/PATCH/DELETE /tasks` | 인계 메모 및 교대 전후 할 일 체크리스트 |
| `pumasi-care` (`/api/care`) | `GET /whoami`, `POST/GET/DELETE /logs`, `POST /sleep/toggle` | 세션 공유 확인, 6종 돌봄 기록 CRUD, 원터치 수면 타이머 |
| `pumasi-care` (`/api/care`) | `GET /dashboard`, `GET /analysis/daily`, `GET /analysis/weekly`, `GET/PUT /settings` | 실시간 대시보드, 데일리/주간 비교 분석, 가족별 분석 기준 설정 |

---

## 빠른 실행 가이드

### 1. 환경변수 설정
```bash
cp .env.example .env
# .env 파일에서 MYSQL_ROOT_PASSWORD, DB_PASSWORD 등을 원하는 값으로 설정
```

### 2. Docker Compose로 실행 (권장)
```bash
docker compose up -d --build
```
- 접속: `http://localhost` (호스트 80포트 사용 중이면 `.env`의 `HTTP_PORT` 변경)
- 종료: `docker compose down` (DB 데이터까지 초기화하려면 `docker compose down -v`)

### 3. (선택) 테스트 데이터 적재 및 세션 공유 확인
```bash
./scripts/seed-demo.sh       # 가족 코드 TEST2323 테스트 데이터 적재 (빈 DB 권장)
./scripts/verify-session.sh  # Redis session:* / duty:* 키 확인
```

### 4. 개별 `docker run` 방식 실행 (원본 과제 방식)
Docker Hub 이미지를 사용해 개별 컨테이너로 순서대로 기동할 수도 있다. (`.env` 설정 필요)
```bash
./scripts/run-all.sh
./scripts/cleanup.sh      # 컨테이너·네트워크 정리 (볼륨 유지)
./scripts/cleanup.sh all  # 볼륨까지 초기화
```

---

## 디렉터리 구조

```text
pumasi/
├── proxy/          # Nginx 리버스 프록시 (단일 진입점, 경로 라우팅)
├── front/          # 정적 프론트엔드 (HTML/CSS/jQuery)
├── family-api/     # Node.js Express (인증·세션 발급·교대·인수인계)
├── care-api/       # Python FastAPI (세션 검증·돌봄 기록·분석 엔진)
├── db/             # MySQL 8.0 Dockerfile 및 init.sql 스키마
├── scripts/        # 빌드/기동/시딩/세션검증/정리 스크립트
├── docs/           # 개별 docker build/run 명령어 정리
├── docker-compose.yml
├── .env.example
└── .gitignore
```
