/**
  Redis 세션 모듈 (pumasi-family) — 이기종 서버 간 세션 공유의 발급 역할

  express-session 은 쿠키 값을 서명(s:<id>.<sig>)하고 자체 직렬화 형식으로 저장
  즉 FastAPI에서 그대로 읽을 수 없음. 고로 JSON 규약을 사용한다.

  [JSON 규약] (pumasi-care/session.py 와 동일)
  키   : session:<uuid>
  값   : {"userId":1,"familyCode":"TEST2323","relation":"엄마","role":"PRIMARY"}
  TTL  : SESSION_TTL 초 (요청마다 EXPIRE 로 연장 = 슬라이딩 만료)
  쿠키 : SESSION_ID=<uuid>; Path=/; HttpOnly; SameSite=Lax
 **/

const crypto = require('crypto');
const { createClient } = require('redis');

// -------------------------------
// 세션 설정
// -------------------------------
const SESSION_TTL = Number(process.env.SESSION_TTL || 7200); // 2시간
const COOKIE_NAME = 'SESSION_ID';

// -------------------------------
// Redis 연결 설정 (컨테이너명 pumasi-redis 로 접속)
// -------------------------------
const redis = createClient({
  url: `redis://${process.env.REDIS_HOST || 'pumasi-redis'}:${process.env.REDIS_PORT || 6379}`,
});
redis.on('error', (err) => console.log('[redis] 오류:', err.message));

/** 입장 성공 시 호출: UUID 발급 → Redis SET(EX) → 세션 ID 반환 */
async function createSession(user) {
  // 1. 추측 불가능한 세션 ID 생성
  const sid = crypto.randomUUID();
  // 2. 두 서버가 공유할 사용자 정보 (JSON 규약)
  const payload = {
    userId: user.id,
    familyCode: user.family_code,
    relation: user.relation,
    role: user.role,
  };
  // 3. Redis 저장 (TTL 2시간)
  await redis.set(`session:${sid}`, JSON.stringify(payload), { EX: SESSION_TTL });
  return sid;
}

/** 로그아웃 시 Redis 에서 세션 삭제 → 두 서버 모두에서 즉시 무효화 */
async function destroySession(sid) {
  if (sid) await redis.del(`session:${sid}`);
}

/**
 * 인증 미들웨어: 쿠키의 SESSION_ID 로 Redis 조회
 * - 없거나 만료 → 401 (프론트는 로그인 화면으로 이동)
 * - 있으면 TTL 연장 후 req.user 에 세션 정보 주입
 */
async function requireSession(req, res, next) {
  try {
    // 1. 쿠키에서 세션 ID 읽기
    const sid = req.cookies[COOKIE_NAME];
    if (!sid) return res.status(401).json({ message: '로그인이 필요합니다.' });

    // 2. Redis 세션 조회
    const raw = await redis.get(`session:${sid}`);
    if (!raw) return res.status(401).json({ message: '세션이 만료되었습니다.' });

    // 3. 만료 시간 연장 + 세션 정보를 req.user 로 전달
    await redis.expire(`session:${sid}`, SESSION_TTL);
    req.user = JSON.parse(raw);
    req.sid = sid;
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { redis, createSession, destroySession, requireSession, COOKIE_NAME, SESSION_TTL };
