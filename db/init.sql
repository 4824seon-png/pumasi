--     테이블 소유 원칙
--     pumasi-family(Express) : users, babies, handover_notes, handover_tasks, shift_logs
--     pumasi-care(FastAPI)  : care_logs, care_settings
--     서버는 자기 소유 테이블만 읽고 쓴다. 서버 간 공유 정보는 Redis 세션(userId, familyCode, relation)


CREATE DATABASE IF NOT EXISTS pumasi DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE pumasi;

-- 양육자: 가족 코드 + 관계가 곧 로그인 계정
--   같은 가족 안에서 관계는 유일 → UNIQUE(family_code, relation)
--   role 은 관계로 자동 결정 (엄마/아빠 = PRIMARY, 그 외 = TEMP)
CREATE TABLE IF NOT EXISTS users (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  family_code VARCHAR(30) NOT NULL COMMENT '가족 단위 묶음 키 (비밀번호 역할)',
  relation    VARCHAR(20) NOT NULL COMMENT '엄마/아빠/할머니/삼촌 등 = 표시 이름',
  role        ENUM('PRIMARY','TEMP') NOT NULL COMMENT '주양육자/일시양육자',
  created_at  DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_family_relation (family_code, relation)
);

-- 아기 정보 (가족당 1명) : 헤더의 이름 / D+일수 / 몸무게 표시
CREATE TABLE IF NOT EXISTS babies (
  family_code VARCHAR(30)  PRIMARY KEY,
  name        VARCHAR(20)  NOT NULL,
  birth_date  DATE         NULL,
  weight_kg   DECIMAL(4,2) NULL COMMENT '최근 몸무게',
  updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- 인계 메모 : 교대할 때 남긴 메모 + 평소에 남기는 메모
CREATE TABLE IF NOT EXISTS handover_notes (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  family_code VARCHAR(30)  NOT NULL,
  kind        ENUM('HANDOVER','NOTE') NOT NULL COMMENT '교대 메모 / 일반 메모',
  writer      VARCHAR(20)  NOT NULL COMMENT '작성자 관계',
  to_relation VARCHAR(20)  NULL COMMENT '교대 메모일 때 받는 사람',
  content     VARCHAR(200) NOT NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_notes_family (family_code, created_at)
);

-- 교대 전후 인수인계 할 일
CREATE TABLE IF NOT EXISTS handover_tasks (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  family_code VARCHAR(30)  NOT NULL,
  title       VARCHAR(100) NOT NULL,
  is_done     TINYINT(1)   NOT NULL DEFAULT 0,
  created_by  INT          NOT NULL,
  done_by     INT          NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  done_at     DATETIME     NULL,
  INDEX idx_tasks_family (family_code)
);

-- 담당자 교대 이력
CREATE TABLE IF NOT EXISTS shift_logs (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  family_code   VARCHAR(30)  NOT NULL,
  from_user_id  INT          NULL COMMENT '최초 지정 시 NULL',
  to_user_id    INT          NOT NULL,
  memo          VARCHAR(200) NULL,
  pending_tasks INT          NOT NULL DEFAULT 0 COMMENT '교대 시점 미완료 할 일 수',
  created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_shift_family (family_code, created_at)
);

-- 모든 돌봄 기록
--   started_at : 기록 시각(수유·수면은 시작 시각)
--   ended_at   : 수유 종료(시간 입력 시) / 수면 종료 (NULL = 자는 중)
CREATE TABLE IF NOT EXISTS care_logs (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  family_code VARCHAR(30) NOT NULL,
  user_id     INT         NOT NULL,
  writer      VARCHAR(20) NOT NULL COMMENT '기록자 관계(세션에서 복사) → care 서버가 users 를 조회하지 않기 위함',
  log_type    ENUM('FEED','DIAPER','SLEEP','BATH','MED','VOMIT') NOT NULL,
  feed_type   ENUM('BREAST','FORMULA','PUMPED') NULL COMMENT '직수/분유/유축',
  amount_ml   INT         NULL,
  diaper_type ENUM('PEE','POO','BOTH') NULL COMMENT '오줌/똥/둘다',
  stool_color VARCHAR(20) NULL COMMENT 'GOLDEN/BROWN/GREEN/WHITE/RED/BLACK',
  stool_state VARCHAR(20) NULL COMMENT 'NORMAL/LOOSE/HARD',
  memo        VARCHAR(200) NULL,
  started_at  DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ended_at    DATETIME    NULL,
  INDEX idx_care_family_time (family_code, started_at),
  INDEX idx_care_family_type (family_code, log_type, started_at)
);

-- 가족별 분석 기준 (설정 탭)
CREATE TABLE IF NOT EXISTS care_settings (
  family_code         VARCHAR(30) PRIMARY KEY,
  feed_interval_min   INT NOT NULL DEFAULT 180 COMMENT '수유 간격 목표',
  diaper_interval_min INT NOT NULL DEFAULT 120 COMMENT '기저귀 간격 목표',
  feed_merge_min      INT NOT NULL DEFAULT 30  COMMENT 'N분 이내 연속 수유는 1회로 계산 (0=사용 안 함)',
  updated_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

