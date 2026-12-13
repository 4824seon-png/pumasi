/**
 * MySQL 연결 모듈 (pumasi-family)
 * - mysql2/promise 커넥션 풀 사용 → 요청마다 연결을 새로 만들지 않음
 * - 접속 정보는 docker run -e 로 주입 (코드에 하드코딩하지 않음)
 * - DB 컨테이너는 최초 기동 시 초기화에 10~20초가 걸리므로 waitForDb()로 재시도
 */
const mysql = require('mysql2/promise');

// DB 커넥션 풀 설정
const pool = mysql.createPool({
  host: process.env.DB_HOST || 'pumasi-db',   // 같은 네트워크(pumasi-net)의 컨테이너명 = 호스트명
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'pumasi',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'pumasi',
  timezone: '+09:00',          // DATETIME 을 KST 로 해석
  dateStrings: true,           // DATETIME 을 문자열('YYYY-MM-DD HH:MM:SS')로 받아 시간대 변환 혼선 방지
  connectionLimit: 10,         // 동시에 열어 둘 최대 연결 수
});


// DB 준비 대기 함수
/** DB 가 응답할 때까지 최대 retries 회, delayMs 간격으로 SELECT 1 재시도 */
async function waitForDb(retries = 30, delayMs = 2000) {
  for (let i = 1; i <= retries; i++) {
    try {
      await pool.query('SELECT 1');
      console.log(`[db] MySQL 연결 성공 (${i}회차)`);
      return;
    } catch (err) {
      console.log(`[db] MySQL 대기 중... (${i}/${retries}) ${err.code || err.message}`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error('MySQL 연결 실패');
}

module.exports = { pool, waitForDb };
