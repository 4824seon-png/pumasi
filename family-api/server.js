/**
  pumasi-family: 가족 입장, 세션 발급, 육아 교대 및 인수인계 API (Node.js Express)

  - 라우팅: pumasi-proxy(/api/family/*)에서 접두어 제거 후 본 서버(:3000/*)로 전달
    예) 브라우저 POST /api/family/enter → 이 서버 POST /enter
  - 인증 모델: 비밀번호 없이 [가족 코드 + 관계] 조합(UNIQUE)으로 사용자 식별
  - 저장소 전략:
    · Redis: session:<uuid> (pumasi-care 공유), duty:<family_code> (실시간 담당자)
    · MySQL: 영속 데이터 및 교대 이력 (Redis 캐시 유실 시 shift_logs 마지막 이력으로 복구)
 */
const express = require('express');
const cookieParser = require('cookie-parser');
const { pool, waitForDb } = require('./db');
const { redis, createSession, destroySession, requireSession, COOKIE_NAME, SESSION_TTL } = require('./session');

const app = express();
const PORT = Number(process.env.PORT || 3000);


// 관계(사용자 유형) 설정
const RELATIONS = ['엄마', '아빠', '할머니·할아버지', '외할머니·외할아버지', '친척'];
const PRIMARY_RELATIONS = ['엄마', '아빠']; // 주양육자(PRIMARY), 그 외는 일시양육자(TEMP)
const CUSTOM_RELATION = /^[가-힣a-zA-Z·\s]{1,10}$/; // 직접 입력 허용 규칙 (예: 삼촌, 베이비시터)


// 공통 미들웨어
app.use(express.json());   // JSON 요청 바디 → req.body
app.use(cookieParser());   // Cookie 헤더 → req.cookies (SESSION_ID 읽기용)

// 컨테이너 라우팅 및 세션 공유 확인용 응답 헤더
app.use((req, res, next) => {
  res.set('X-Served-By', 'pumasi-family');
  next();
});

// 주양육자(엄마·아빠) 권한 검증 미들웨어 (requireSession 이후 사용)
function requirePrimary(req, res, next) {
  if (req.user.role !== 'PRIMARY') {
    return res.status(403).json({ message: '설정 변경은 주양육자(엄마·아빠)만 할 수 있어요.' });
  }
  next();
}

// async 핸들러에서 발생한 예외를 맨 아래 에러 핸들러(500)로 넘기는 래퍼
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

// 헬스 체크 (컨테이너 기동 확인용)
app.get('/health', (req, res) => res.json({ status: 'ok', server: 'pumasi-family' }));

// 1. 입장 API (가입 + 로그인 통합)
// URL: POST /api/family/enter   body: { familyCode, relation }

// 기존 구성원이면 로그인, 없으면 자동 등록 후 세션 쿠키 발급
app.post('/enter', wrap(async (req, res) => {
  // 1. 가족 코드 검증 (대문자로 통일 → test2323 / TEST2323 같은 가족)
  const { familyCode, relation } = req.body || {};
  const code = String(familyCode || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{4,20}$/.test(code)) {
    return res.status(400).json({ message: '가족 코드는 영문/숫자 4~20자로 입력해 주세요.' });
  }
  // 2. 관계 검증 (선택지 또는 직접 입력 규칙)
  const rel = String(relation || '').trim();
  if (!RELATIONS.includes(rel) && !CUSTOM_RELATION.test(rel)) {
    return res.status(400).json({ message: '관계를 선택하거나 10자 이내(한글/영문)로 입력해 주세요.' });
  }

  // 3. 사용자 조회, 없으면 등록 (엄마·아빠 = PRIMARY, 그 외 = TEMP)
  let [[user]] = await pool.query('SELECT * FROM users WHERE family_code = ? AND relation = ?', [code, rel]);
  let isNew = false;
  if (!user) {
    const role = PRIMARY_RELATIONS.includes(rel) ? 'PRIMARY' : 'TEMP';
    // 동시 요청으로 인한 중복 생성 방지를 위해 INSERT IGNORE 사용
    await pool.query('INSERT IGNORE INTO users (family_code, relation, role) VALUES (?,?,?)', [code, rel, role]);
    [[user]] = await pool.query('SELECT * FROM users WHERE family_code = ? AND relation = ?', [code, rel]);
    isNew = true;
  }

  // 4. Redis 세션 생성 (session.js → SET session:<uuid>)
  const sid = await createSession(user);
  // 5. 세션 ID 쿠키 발급
  res.cookie(COOKIE_NAME, sid, {
    path: '/', // /api/family, /api/care 경로 모두 쿠키 전송
    httpOnly: true, // JS 에서 쿠키 접근 불가 (XSS 탈취 방지)
    sameSite: 'lax',
    maxAge: SESSION_TTL * 1000,
  });
  // 6. 결과 반환
  res.json({
    message: isNew ? `${code} 가족에 ${rel}(으)로 처음 입장했어요.` : `${rel}님 환영합니다.`,
    user: { userId: user.id, familyCode: user.family_code, relation: user.relation, role: user.role },
  });
}));

// 2. 로그아웃 API

// URL: POST /api/family/logout
app.post('/logout', wrap(async (req, res) => {
  // 1. Redis 세션 삭제 → pumasi-care 에서도 즉시 401
  await destroySession(req.cookies[COOKIE_NAME]);
  // 2. 브라우저 쿠키 삭제
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.json({ message: '로그아웃 완료' });
}));


// 3. 세션·가족 조회 API
// URL: GET /api/family/me | /relations | /members

// 현재 로그인 사용자 (Redis 세션 내용 그대로)
app.get('/me', requireSession, (req, res) => res.json(req.user));

// 관계 선택지 (입장 화면 칩 목록 → 서버 검증 목록과 항상 일치)
app.get('/relations', (req, res) => res.json({ relations: RELATIONS, primary: PRIMARY_RELATIONS }));

// 같은 가족 구성원 목록 (교대 대상 선택, 설정 화면)
app.get('/members', requireSession, wrap(async (req, res) => {
  const [rows] = await pool.query(
    'SELECT id AS userId, relation, role, created_at AS joinedAt FROM users WHERE family_code = ? ORDER BY role, id',
    [req.user.familyCode]
  );
  res.json(rows);
}));



// 4. 아기 정보 API (가족당 1명)
// URL: GET /api/family/baby   |   PUT /api/family/baby (주양육자만)

// 한국식 나이 계산(출생일 = D+1) 및 타임존 일관성을 위해 DB CURDATE() 사용
// 예: 9/8 출생, 오늘 11/23 → DATEDIFF 76 + 1 = D+77
app.get('/baby', requireSession, wrap(async (req, res) => {
  const [[baby]] = await pool.query(
    `SELECT name, DATE_FORMAT(birth_date, '%Y-%m-%d') AS birthDate, weight_kg AS weightKg,
            IF(birth_date IS NULL, NULL, DATEDIFF(CURDATE(), birth_date) + 1) AS dDay
       FROM babies WHERE family_code = ?`,
    [req.user.familyCode]
  );
  // DECIMAL 은 문자열로 오므로 숫자로 변환
  res.json({ baby: baby ? { ...baby, weightKg: baby.weightKg == null ? null : Number(baby.weightKg) } : null });
}));

// 아기 정보 등록 및 수정 (UPSERT)
app.put('/baby', requireSession, requirePrimary, wrap(async (req, res) => {
  // 1. 입력값 검증 (이름 20자, 날짜 형식, 몸무게 0.5~30kg)
  const { name, birthDate, weightKg } = req.body || {};
  const nm = String(name || '').trim();
  if (!nm || nm.length > 20) return res.status(400).json({ message: '아기 이름(애칭)을 20자 이내로 입력해 주세요.' });
  if (birthDate && !/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) return res.status(400).json({ message: '생년월일 형식이 올바르지 않습니다.' });
  const w = weightKg === '' || weightKg == null ? null : Number(weightKg);
  if (w != null && !(w >= 0.5 && w <= 30)) return res.status(400).json({ message: '몸무게는 0.5~30kg 사이로 입력해 주세요.' });

  // 2. 생년월일 범위 검증 (미래 / 3년 초과 거절, DB 날짜 기준)
  if (birthDate) {
    const [[chk]] = await pool.query('SELECT ? > CURDATE() AS future, ? < CURDATE() - INTERVAL 3 YEAR AS old', [birthDate, birthDate]);
    if (chk.future) return res.status(400).json({ message: '생년월일이 미래일 수 없어요.' });
    if (chk.old) return res.status(400).json({ message: '3년 이내 생년월일만 입력할 수 있어요.' });
  }

  // 3. 없으면 INSERT, 있으면 UPDATE (family_code 가 PK)
  await pool.query(
    `INSERT INTO babies (family_code, name, birth_date, weight_kg) VALUES (?,?,?,?)
     ON DUPLICATE KEY UPDATE name = VALUES(name), birth_date = VALUES(birth_date), weight_kg = VALUES(weight_kg)`,
    [req.user.familyCode, nm, birthDate || null, w]
  );
  res.json({ message: '아기 정보를 저장했어요.' });
}));


// 5. 교대 인수인계: 담당자 API
// URL: GET /api/family/duty | POST /api/family/duty/handover | GET /api/family/duty/logs

// Redis 캐시 우선 조회 후, 미스 시 shift_logs 마지막 이력으로 복구
async function getDuty(familyCode) {
  // 1. Redis 에 현재 담당자가 있으면 그대로 사용
  const raw = await redis.get(`duty:${familyCode}`);
  if (raw) return JSON.parse(raw);

  // 2. 없으면 (Redis 재시작 등) 마지막 교대 이력으로 복구
  const [[last]] = await pool.query(
    `SELECT s.to_user_id AS userId, u.relation, u.role, s.created_at AS since
       FROM shift_logs s JOIN users u ON u.id = s.to_user_id
      WHERE s.family_code = ? ORDER BY s.id DESC LIMIT 1`,
    [familyCode]
  );
  if (!last) return null;
  // 3. 복구한 값을 Redis 에 다시 저장
  await redis.set(`duty:${familyCode}`, JSON.stringify(last));
  return last;
}

app.get('/duty', requireSession, wrap(async (req, res) => {
  res.json({ duty: await getDuty(req.user.familyCode) });
}));

// 담당자 교대: 미완료 할 일 수 스냅샷과 함께 이력 기록 후 Redis 현재 담당자 갱신
app.post('/duty/handover', requireSession, wrap(async (req, res) => {
  const { toUserId, memo } = req.body || {};
  const familyCode = req.user.familyCode;

  // 1. 교대 대상 확인 (같은 가족 구성원만)
  const [[target]] = await pool.query(
    'SELECT id, relation, role FROM users WHERE id = ? AND family_code = ?',
    [toUserId, familyCode]
  );
  if (!target) return res.status(400).json({ message: '같은 가족 구성원만 지정할 수 있습니다.' });

  // 2. 이미 담당 중인 사람에게 교대 방지
  const current = await getDuty(familyCode);
  if (current && current.userId === target.id) {
    return res.status(400).json({ message: `이미 ${target.relation}님이 담당 중이에요.` });
  }

  // 3. 미완료 할 일 수 집계 → 교대 이력에 함께 기록
  const [[{ pending }]] = await pool.query(
    'SELECT COUNT(*) AS pending FROM handover_tasks WHERE family_code = ? AND is_done = 0',
    [familyCode]
  );
  await pool.query(
    'INSERT INTO shift_logs (family_code, from_user_id, to_user_id, memo, pending_tasks) VALUES (?,?,?,?,?)',
    [familyCode, current ? current.userId : null, target.id, (memo || '').slice(0, 200) || null, pending]
  );

  // 4. 교대 메모가 있으면 대시보드 노출을 위해 handover_notes에도 동시 등록
  const memoText = (memo || '').trim().slice(0, 200);
  if (memoText) {
    await pool.query(
      "INSERT INTO handover_notes (family_code, kind, writer, to_relation, content) VALUES (?, 'HANDOVER', ?, ?, ?)",
      [familyCode, req.user.relation, target.relation, memoText]
    );
  }

  // 5. Redis 현재 담당자 갱신 (시각은 DB 기준)
  const [[{ now }]] = await pool.query('SELECT DATE_FORMAT(NOW(), "%Y-%m-%d %H:%i:%s") AS now');
  const duty = { userId: target.id, relation: target.relation, role: target.role, since: now };
  await redis.set(`duty:${familyCode}`, JSON.stringify(duty));

  // 6. 결과 반환
  const tail = pending > 0 ? ` (남은 할 일 ${pending}개 함께 인계)` : '';
  res.json({ message: `${target.relation}님에게 교대했어요.${tail}`, duty, pending });
}));

// 최근 교대 이력 10건 (보낸 사람은 최초 지정 시 없으므로 LEFT JOIN)
app.get('/duty/logs', requireSession, wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT s.id, f.relation AS fromName, t.relation AS toName, s.memo, s.pending_tasks AS pending,
            s.created_at AS createdAt
       FROM shift_logs s
       LEFT JOIN users f ON f.id = s.from_user_id
       JOIN users t ON t.id = s.to_user_id
      WHERE s.family_code = ? ORDER BY s.id DESC LIMIT 10`,
    [req.user.familyCode]
  );
  res.json(rows);
}));


// 6. 교대 인수인계: 인계 메모 API
// URL: GET / POST /api/family/notes   |   DELETE /api/family/notes/:id

// 최근 메모 5건 (교대 메모 HANDOVER + 일반 메모 NOTE)
app.get('/notes', requireSession, wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT id, kind, writer, to_relation AS toRelation, content, created_at AS createdAt
       FROM handover_notes WHERE family_code = ? ORDER BY id DESC LIMIT 5`,
    [req.user.familyCode]
  );
  res.json(rows);
}));

// 일반 메모 등록 (작성자는 세션의 관계)
app.post('/notes', requireSession, wrap(async (req, res) => {
  const content = String((req.body || {}).content || '').trim();
  if (!content) return res.status(400).json({ message: '메모 내용을 입력해 주세요.' });
  await pool.query(
    "INSERT INTO handover_notes (family_code, kind, writer, content) VALUES (?, 'NOTE', ?, ?)",
    [req.user.familyCode, req.user.relation, content.slice(0, 200)]
  );
  res.status(201).json({ message: '메모를 남겼어요.' });
}));

// 메모 삭제 (family_code 조건으로 다른 가족 메모 삭제 방지)
app.delete('/notes/:id', requireSession, wrap(async (req, res) => {
  await pool.query('DELETE FROM handover_notes WHERE id = ? AND family_code = ?', [req.params.id, req.user.familyCode]);
  res.json({ message: '메모를 지웠어요.' });
}));



// 7. 교대 인수인계: 할 일 API
// URL: GET / POST / DELETE /api/family/tasks   |   PATCH / DELETE /api/family/tasks/:id

// 할 일 목록 (미완료 먼저, 등록자·완료자 관계 표시)
app.get('/tasks', requireSession, wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT t.id, t.title, t.is_done AS isDone, c.relation AS createdBy, d.relation AS doneBy,
            t.created_at AS createdAt, t.done_at AS doneAt
       FROM handover_tasks t
       JOIN users c ON c.id = t.created_by
       LEFT JOIN users d ON d.id = t.done_by
      WHERE t.family_code = ?
      ORDER BY t.is_done ASC, t.id DESC`,
    [req.user.familyCode]
  );
  res.json(rows);
}));

// 할 일 등록 (최대 100자)
app.post('/tasks', requireSession, wrap(async (req, res) => {
  const title = String((req.body || {}).title || '').trim();
  if (!title) return res.status(400).json({ message: '할 일을 입력해 주세요.' });
  const [r] = await pool.query(
    'INSERT INTO handover_tasks (family_code, title, created_by) VALUES (?,?,?)',
    [req.user.familyCode, title.slice(0, 100), req.user.userId]
  );
  res.status(201).json({ id: r.insertId });
}));

// 완료 토글
// MySQL UPDATE는 SET 절을 왼쪽부터 순차 평가하므로 변경된 is_done 값을 기준으로 done_by/done_at이 결정
// 예: 0 → 1 이 되면 완료자·완료 시각 기록, 1 → 0 이 되면 NULL 로 초기화
app.patch('/tasks/:id', requireSession, wrap(async (req, res) => {
  const [r] = await pool.query(
    `UPDATE handover_tasks
        SET is_done = 1 - is_done,
            done_by = IF(is_done = 1, ?, NULL),
            done_at = IF(is_done = 1, NOW(), NULL)
      WHERE id = ? AND family_code = ?`,
    [req.user.userId, req.params.id, req.user.familyCode]
  );
  if (r.affectedRows === 0) return res.status(404).json({ message: '할 일이 없습니다.' });
  res.json({ message: '변경 완료' });
}));

// 할 일 1건 삭제
app.delete('/tasks/:id', requireSession, wrap(async (req, res) => {
  await pool.query('DELETE FROM handover_tasks WHERE id = ? AND family_code = ?', [req.params.id, req.user.familyCode]);
  res.json({ message: '삭제 완료' });
}));

// 완료된 할 일 일괄 삭제
app.delete('/tasks', requireSession, wrap(async (req, res) => {
  const [r] = await pool.query('DELETE FROM handover_tasks WHERE family_code = ? AND is_done = 1', [req.user.familyCode]);
  res.json({ message: `완료된 할 일 ${r.affectedRows}개 정리` });
}));



// 에러 핸들링 및 서버 기동

// wrap() 으로 넘어온 예외를 500 으로 응답
app.use((err, req, res, next) => {
  console.error('[error]', err);
  res.status(500).json({ message: '서버 오류가 발생했습니다.' });
});

// Redis 및 MySQL 연결 완료 후 HTTP 요청 수신 시작
(async () => {
  // 1. Redis 연결
  await redis.connect();
  console.log('[redis] 연결 성공');
  // 2. MySQL 준비 대기 (최초 초기화 10~20초)
  await waitForDb();
  // 3. 포트 오픈
  app.listen(PORT, '0.0.0.0', () => console.log(`[pumasi-family] listening on :${PORT}`));
})().catch((err) => {
  console.error('[pumasi-family] 기동 실패:', err);
  process.exit(1);
});
