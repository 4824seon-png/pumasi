/**
 * 품앗이 프론트엔드 (jQuery, 빌드 없음)
 *
 * 통신 구조: 모든 요청은 같은 출처(pumasi-proxy :80)로 보낸다.
 *   FAMILY = /api/family → pumasi-family (Node.js Express) : 입장·세션 발급·교대·할 일
 *   CARE  = /api/care  → pumasi-care  (Python FastAPI)  : 돌봄 기록·분석·설정
 *
 * 세션: 입장 시 Express 가 HttpOnly 쿠키(SESSION_ID)를 내려준다.
 *   같은 출처라 브라우저가 두 API 모두에 쿠키를 자동 첨부 → JS 는 세션 값을 직접 다루지 않는다.
 *   어느 서버든 401 을 주면 세션 만료로 보고 입장 화면으로 이동한다.
 *
 * 실시간 표시
 *   - 경과 시간: 서버가 준 elapsedSec + (지금 - 받은 시각) 을 1초마다 다시 그림
 *   - 가족 간 공유: 30초 폴링으로 다른 구성원의 기록·교대를 반영 (WebSocket 대비 단순·안정)
 */
const FAMILY = '/api/family';
const CARE = '/api/care';
const POLL_MS = 30000;

const state = {
  me: null,            // 세션 사용자 {userId, familyCode, relation, role}
  tab: 'dash',
  dash: null,          // 마지막 /dashboard 응답
  dashAt: 0,           // 그 응답을 받은 시각(ms) → 실시간 타이머 기준
  logFilter: 'ALL',
  anMode: 'daily',
  anDay: null,         // 데일리 분석 날짜 'YYYY-MM-DD'
  anEnd: null,         // 주간 분석 끝 날짜
  modalType: 'FEED',
  dutyUserId: null,    // 현재 담당자 id → 교대 시트의 기본 대상 계산
  pendingTasks: 0,     // 미완료 할 일 수 → 교대 시 경고
};
let pollTimer = null;

const LABEL = { FEED: '수유', DIAPER: '기저귀', SLEEP: '수면', BATH: '목욕', MED: '영양제', VOMIT: '구토' };
const ICON = { FEED: '🍼', DIAPER: '🩲', SLEEP: '💤', BATH: '🛁', MED: '💊', VOMIT: '🤮' };
const WEEK = ['일', '월', '화', '수', '목', '금', '토'];

/* ===================================================================== */
/* 공통 유틸                                                              */
/* ===================================================================== */

/**
 * $.ajax 래퍼
 * @param {string} method HTTP 메서드
 * @param {string} url    FAMILY/CARE 기준 경로
 * @param {object} [data] JSON 바디 (GET 은 생략)
 */
function api(method, url, data) {
  // 1. JSON 으로 요청 (같은 출처라 쿠키 SESSION_ID 는 브라우저가 자동 첨부)
  return $.ajax({
    method, url,
    contentType: 'application/json',
    data: data ? JSON.stringify(data) : undefined,
    dataType: 'json',
  }).fail((xhr) => {
    // 2. 어느 서버든 401 이면 세션 만료로 보고 입장 화면으로
    if (xhr.status === 401 && state.me) {       // 로그인 상태였는데 401 → 세션 만료
      toast('세션이 만료되었습니다. 다시 입장해 주세요.');
      showEnter();
    }
  });
}

/** 서버 에러 메시지 (Express: message / FastAPI: detail) */
function errMsg(xhr) {
  const j = xhr.responseJSON || {};
  if (Array.isArray(j.detail)) return '입력값을 확인해 주세요.';   // FastAPI 422
  return j.message || j.detail || '요청에 실패했습니다.';
}

/** 사용자 입력을 HTML 에 넣기 전 이스케이프 (XSS 방지) */
const esc = (s) => $('<div>').text(s == null ? '' : String(s)).html();

/**
 * 하단 토스트 메시지
 * @param {string}   text   표시할 문구
 * @param {Function} [undo] 주면 [되돌리기] 버튼을 5초간 표시 (원탭 기록 실수 방지)
 */
function toast(text, undo) {
  const $t = $('#toast');
  $('#toast-text').text(text);
  $('#toast-undo').toggleClass('hidden', !undo).off('click').on('click', () => { $t.removeClass('show'); undo(); });
  $t.toggleClass('has-undo', !!undo).addClass('show');
  clearTimeout($t.data('timer'));
  $t.data('timer', setTimeout(() => $t.removeClass('show has-undo'), undo ? 5000 : 2600));
}

/** 방금 추가한 기록을 지우는 되돌리기 동작 (POST /logs 응답의 id 사용) */
const undoLog = (id) => () =>
  api('DELETE', `${CARE}/logs/${id}`).done(() => { toast('기록을 취소했어요.'); refreshCurrent(); });

/** 경과 초 → "3시간 5분" / "2일 4시간" (큰 카드·기타 카드용) */
function fmtElapsed(sec) {
  const m = Math.floor(sec / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d > 0) return `${d}일 ${h % 24}시간`;
  if (h > 0) return `${h}시간 ${m % 60}분`;
  return `${m}분`;
}
/** 경과 초 → "1시간 02분 09초" (수면 타이머용) */
function fmtClock(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}시간 ${p(m)}분 ${p(s)}초` : `${m}분 ${p(s)}초`;
}
/** 분 → "4시간 48분" */
function fmtMin(min) {
  if (min == null) return '-';
  min = Math.round(min);
  const h = Math.floor(min / 60), m = min % 60;
  return h ? (m ? `${h}시간 ${m}분` : `${h}시간`) : `${m}분`;
}

/* 날짜 문자열('YYYY-MM-DD') 다루기: 로컬 시간대 Date 로 변환해 계산 */
const toDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const toStr = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (s, n) => { const d = toDate(s); d.setDate(d.getDate() + n); return toStr(d); };
const todayStr = () => toStr(new Date());
const korDate = (s) => { const d = toDate(s); return `${d.getMonth() + 1}월 ${d.getDate()}일 (${WEEK[d.getDay()]})`; };
const shortDate = (s) => { const d = toDate(s); return `${d.getMonth() + 1}/${d.getDate()}`; };
/** datetime-local 입력값 형식 'YYYY-MM-DDTHH:MM' */
const hhmm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/** 같은 그룹 안에서 하나만 선택되는 칩 */
$(document).on('click', '.chips .chip', function () {
  $(this).addClass('active').siblings().removeClass('active');
});
const chipVal = (sel) => $(`${sel} .chip.active`).data('v');

/* ===================================================================== */
/* 입장 (Express)                                                          */
/* ===================================================================== */
function showEnter() {
  state.me = null;
  clearInterval(pollTimer);
  $('#app-view').addClass('hidden');
  $('.modal').addClass('hidden');
  // 로그아웃/세션 만료 후 이전 사용자의 가족 코드·메시지가 남지 않도록 입장 폼 초기화
  $('#enter-code').val('');
  $('#enter-msg').text('');
  $('#enter-view').removeClass('hidden');
  // 관계 목록은 서버(Express)가 기준 → 서버 검증 목록과 화면 선택지가 항상 일치
  api('GET', `${FAMILY}/relations`).done(({ relations, primary }) => {
    // 서버 목록 + 마지막에 "기타(직접 입력)" 칩. ⭐ = 주양육자
    $('#enter-relations').html(relations.map((r, i) =>
      `<button type="button" class="chip ${i === 0 ? 'active' : ''}" data-v="${esc(r)}">${esc(r)}${primary.includes(r) ? ' ⭐' : ''}</button>`
    ).join('') + '<button type="button" class="chip" data-v="__custom">기타</button>');
    $('#enter-custom').addClass('hidden').val('');
  });
}

// "기타" 를 고르면 직접 입력칸 표시
$('#enter-relations').on('click', '.chip', function () {
  const custom = $(this).data('v') === '__custom';
  $('#enter-custom').toggleClass('hidden', !custom);
  if (custom) $('#enter-custom').trigger('focus');
});

// 입장 처리 (Express /enter → 세션 쿠키 발급)
$('#enter-form').on('submit', (e) => {
  e.preventDefault();
  // 1. 선택한 관계 (기타면 직접 입력값)
  const picked = chipVal('#enter-relations');
  const relation = picked === '__custom' ? $('#enter-custom').val().trim() : picked;
  if (!relation) { $('#enter-msg').text('관계를 입력해 주세요.'); return; }
  // 2. 입장 요청 → 성공 시 앱 화면으로 전환
  const body = { familyCode: $('#enter-code').val().trim(), relation };
  api('POST', `${FAMILY}/enter`, body)
    .done((res) => { toast(res.message); showApp(res.user); })
    .fail((xhr) => $('#enter-msg').text(errMsg(xhr)));
});

// 입장 후 앱 화면 표시: 헤더 정보 → 아기 정보 → 대시보드 → 30초 폴링 시작
function showApp(user) {
  state.me = user;
  $('#h-code').text(user.familyCode);
  $('#h-me').text(`${user.relation} · ${user.role === 'PRIMARY' ? '주양육자' : '일시양육자'}`);
  $('#enter-view').addClass('hidden');
  $('#app-view').removeClass('hidden');
  loadBaby();
  switchTab('dash');
  clearInterval(pollTimer);
  pollTimer = setInterval(refreshCurrent, POLL_MS);
}

$('#btn-logout').on('click', () => {
  api('POST', `${FAMILY}/logout`).always(() => { toast('로그아웃 되었습니다.'); showEnter(); });
});

/* ===================================================================== */
/* 하단 탭                                                                 */
/* ===================================================================== */
function switchTab(tab) {
  state.tab = tab;
  $('.nav-item').removeClass('active').filter(`[data-tab=${tab}]`).addClass('active');
  $('.tab-page').addClass('hidden');
  $(`#tab-${tab}`).removeClass('hidden');
  window.scrollTo(0, 0);
  refreshCurrent();
}
$('.nav-item').on('click', function () { switchTab($(this).data('tab')); });

/** 현재 탭에 필요한 데이터만 다시 불러오기 (폴링/기록 후 공통) */
function refreshCurrent() {
  if (!state.me) return;
  $('#h-sync').text(`☁️ ${new Date().toTimeString().slice(0, 5)} 동기화`);
  if (state.tab === 'dash') { loadDashboard(); loadHandover(); }
  if (state.tab === 'logs') loadLogs();
  if (state.tab === 'analysis') loadAnalysis();
  if (state.tab === 'settings') loadSettings();
}

/* ===================================================================== */
/* 대시보드 ① 교대 인수인계 (Express)                                        */
/* ===================================================================== */
function loadHandover() {
  loadNotes();
  // 가족 구성원 → 교대 대상 선택지
  api('GET', `${FAMILY}/members`).done((list) => {
    const $sel = $('#handover-to'), prev = $sel.val();
    $sel.html(list.map((m) =>
      `<option value="${m.userId}">${esc(m.relation)}${m.userId === state.me.userId ? ' (나)' : ''}</option>`).join(''));
    if (prev) $sel.val(prev);
  });

  // 현재 담당자 (Redis duty:<가족코드>)
  api('GET', `${FAMILY}/duty`).done(({ duty }) => {
    if (!duty) {
      state.dutyUserId = null;
      $('#duty-name').text('아직 없음');
      $('#duty-since').text('교대 버튼으로 첫 담당자를 지정해 주세요.');
    } else {
      state.dutyUserId = duty.userId;
      $('#duty-name').html(`${esc(duty.relation)}${duty.userId === state.me.userId ? '<span class="mine">나</span>' : ''}`);
      $('#duty-since').text(`${duty.since.slice(5, 16).replace('-', '/')} 부터 담당`);
    }
  });

  api('GET', `${FAMILY}/duty/logs`).done((logs) => {
    $('#duty-logs').html(logs.slice(0, 3).map((l) =>
      `<li>${esc(l.createdAt.slice(5, 16).replace('-', '/'))} · ${esc(l.fromName || '시작')} → <b>${esc(l.toName)}</b>` +
      `${l.pending ? ` · 할 일 ${l.pending}개 인계` : ''}${l.memo ? ` · "${esc(l.memo)}"` : ''}</li>`).join(''));
  });

  api('GET', `${FAMILY}/tasks`).done((list) => {
    const left = list.filter((t) => !t.isDone).length;
    state.pendingTasks = left;  // 교대 시트에서 "남은 할 일 N개 함께 인계" 안내에 사용
    $('#task-left').text(left ? `남은 ${left}개` : '');
    $('#task-left-badge').text(`할 일 ${left}개 남음`).toggleClass('hidden', !left);
    $('#task-list').html(list.length ? list.map((t) => `
      <li class="${t.isDone ? 'done' : ''}" data-id="${t.id}">
        <input type="checkbox" class="toggle" ${t.isDone ? 'checked' : ''}>
        <span class="t">${esc(t.title)}</span>
        <span class="meta">${t.isDone ? `✔ ${esc(t.doneBy)} ${esc(t.doneAt.slice(11, 16))}` : `${esc(t.createdBy)} 등록`}</span>
        <button class="del" title="삭제">✕</button>
      </li>`).join('') : '<li class="empty">등록된 할 일이 없어요.</li>');
  });
}

// 교대 시트 열기: 기본 대상은 "현재 담당자가 아닌 첫 번째 가족", 남은 할 일이 있으면 경고
$('#btn-open-handover').on('click', () => {
  const $sel = $('#handover-to');
  const other = $sel.find('option').filter((_, o) => Number(o.value) !== state.dutyUserId).first();
  if (other.length) $sel.val(other.val());
  $('#handover-pending').text(`⚠️ 아직 안 한 할 일 ${state.pendingTasks}개가 함께 넘어가요.`)
    .toggleClass('hidden', !state.pendingTasks);
  $('#handover-modal').removeClass('hidden');
});

$('#btn-handover').on('click', () => {
  api('POST', `${FAMILY}/duty/handover`, { toUserId: Number($('#handover-to').val()) })
    .done((res) => { toast(res.message); $('#handover-modal').addClass('hidden'); loadHandover(); })
    .fail((xhr) => toast(errMsg(xhr)));
});

/* 인계 메모: 교대 메모(노란 강조) + 일반 메모, 최신 5건 */
function loadNotes() {
  api('GET', `${FAMILY}/notes`).done((list) => {
    $('#note-list').html(list.length ? list.map((n) => `
      <li class="${n.kind === 'HANDOVER' ? 'handover' : ''}" data-id="${n.id}">
        <div class="who">${n.kind === 'HANDOVER' ? `🔁 ${esc(n.writer)} → ${esc(n.toRelation)} 교대 메모` : `📝 ${esc(n.writer)}`}
          · ${esc(n.createdAt.slice(5, 16).replace('-', '/'))}</div>
        <div class="txt">${esc(n.content)}</div>
        <button class="del" title="삭제">✕</button>
      </li>`).join('') : '<li class="empty">아직 남긴 메모가 없어요.</li>');
  });
}
function addNote() {
  const content = $('#note-input').val().trim();
  if (!content) return;
  api('POST', `${FAMILY}/notes`, { content })
    .done(() => { $('#note-input').val(''); loadNotes(); })
    .fail((xhr) => toast(errMsg(xhr)));
}
$('#btn-note').on('click', addNote);
$('#note-input').on('keydown', (e) => { if (e.key === 'Enter') addNote(); });
$('#note-list').on('click', '.del', function () {
  api('DELETE', `${FAMILY}/notes/${$(this).closest('li').data('id')}`).done(loadNotes);
});

function addTask(title) {
  if (!title) return;
  api('POST', `${FAMILY}/tasks`, { title })
    .done(() => { $('#task-title').val(''); loadHandover(); })
    .fail((xhr) => toast(errMsg(xhr)));
}
$('#btn-task').on('click', () => addTask($('#task-title').val().trim()));
$('#task-title').on('keydown', (e) => { if (e.key === 'Enter') addTask($('#task-title').val().trim()); });
$('.quick-task').on('click', function () { addTask($(this).text()); });
$('#btn-task-clear').on('click', () => api('DELETE', `${FAMILY}/tasks`).done((r) => { toast(r.message); loadHandover(); }));

// 동적으로 그려지는 항목 → 부모(#task-list)에 이벤트 위임
$('#task-list')
  .on('change', '.toggle', function () { api('PATCH', `${FAMILY}/tasks/${$(this).closest('li').data('id')}`).done(loadHandover); })
  .on('click', '.del', function () { api('DELETE', `${FAMILY}/tasks/${$(this).closest('li').data('id')}`).done(loadHandover); });

/* ===================================================================== */
/* 대시보드 ② 수유·기저귀·기타 (FastAPI)                                    */
/* ===================================================================== */
function loadDashboard() {
  api('GET', `${CARE}/dashboard`).done((d) => {
    // 1. 응답과 받은 시각 저장 → tick() 이 이 기준으로 1초마다 경과 시간 계산
    state.dash = d;
    state.dashAt = Date.now();

    // 2. 수유·기저귀 카드 설명 / 목표 간격
    ['feed', 'diaper'].forEach((k) => {
      const c = d[k];
      $(`#${k}-detail`).text(c.exists ? `${c.detail} | ${c.time} · ${c.writer}` : `${LABEL[k.toUpperCase()]} 기록 없음`);
      $(`#${k}-target`).text(fmtMin(c.targetMin));
    });

    // 3. 최근 24시간 대변 경고
    $('#stool-warnings').html(d.stoolWarnings.map((w) => `<li>⚠️ ${esc(w.message)}</li>`).join(''));

    // 4. 기타 카드 날짜, 수면 버튼(▶/■) 상태
    ['BATH', 'MED', 'VOMIT'].forEach((t) => {
      const c = d.others[t];
      $(`#etc-${t}-date`).text(c.exists ? c.date : '');
    });
    $('#btn-sleep').attr('class', `sleep-btn ${d.sleep.sleeping ? 'stop' : 'start'}`)
      .attr('title', d.sleep.sleeping ? '깼어요 (수면 종료)' : '재우기 (수면 시작)');
    $('#sleep-label').text(d.sleep.sleeping ? '잠든 지' : '깬 지');
    tick();
  });
}

/**
 * 1초마다 경과 시간/진행바 갱신 (서버 재조회 없이)
 * 경과 = 서버 elapsedSec + (지금 - 응답 받은 시각)
 */
function tick() {
  const d = state.dash;
  if (!d || state.tab !== 'dash') return;
  // 응답을 받은 뒤 흐른 초 → 서버 elapsedSec 에 더함
  const plus = Math.floor((Date.now() - state.dashAt) / 1000);

  // 1. 수유·기저귀: 경과 시간 + 진행바 (목표 간격 대비 75% 미만 초록, 100% 미만 주황, 이상 빨강)
  ['feed', 'diaper'].forEach((k) => {
    const c = d[k];
    if (!c.exists) { $(`#${k}-elapsed`).text('-'); $(`#${k}-bar`).css('width', 0); return; }
    const sec = c.elapsedSec + plus;
    const ratio = Math.min(sec / 60 / c.targetMin, 1);
    const level = ratio < 0.75 ? 'ok' : ratio < 1 ? 'watch' : 'alert';
    $(`#${k}-elapsed`).html(`${fmtElapsed(sec)}<small>전</small>`);
    $(`#${k}-bar`).css('width', `${Math.max(ratio * 100, 3)}%`).attr('class', level); // 최소 3% 는 보이게
  });

  // 2. 기타 기록: "n시간 전"
  ['BATH', 'MED', 'VOMIT'].forEach((t) => {
    const c = d.others[t];
    $(`#etc-${t}-val`).text(c.exists ? `${fmtElapsed(c.elapsedSec + plus)} 전` : '기록 없음');
  });

  // 3. 수면: 잠든 지 / 깬 지 (초 단위 타이머)
  const s = d.sleep;
  $('#sleep-elapsed').text(s.exists ? fmtClock(s.elapsedSec + plus) : '기록 없음');
}
setInterval(tick, 1000);

// 기타 카드 탭 → 지금 시각으로 바로 기록
$('.etc-card.tap').on('click', function (e) {
  if ($(e.target).closest('[data-open]').length) return;  // 카드 안의 ＋ 는 모달 열기 (바로 기록 X)
  const t = $(this).data('quick');
  api('POST', `${CARE}/logs`, { logType: t })
    .done((r) => { toast(`${ICON[t]} ${r.message}`, undoLog(r.id)); loadDashboard(); })
    .fail((xhr) => toast(errMsg(xhr)));
});

// 수면 원터치 (시작 ↔ 종료). 수면은 기록 추가 창 없이 이 ▶/■ 버튼으로만 기록한다.
$('#btn-sleep').on('click', () => {
  api('POST', `${CARE}/sleep/toggle`).done((r) => { toast(`💤 ${r.message}`); loadDashboard(); });
});

/* ===================================================================== */
/* 기록 추가 모달 (FastAPI)                                                 */
/* ===================================================================== */
function openModal(type) {
  state.modalType = type;
  $('#m-type .chip').removeClass('active').filter(`[data-v=${type}]`).addClass('active');
  setModalNow();
  $('#m-memo').val('');
  $('#m-dur').val('');
  renderModal();
  $('#modal').removeClass('hidden');
}
/** 시각 입력 초기화: 오늘 + 현재 시:분 */
function setModalNow() {
  $('#m-day .chip').removeClass('active').first().addClass('active');
  $('#m-time').val(hhmm(new Date()));
}
$('#m-now').on('click', setModalNow);

/**
 * 칩(오늘/어제/그제) + 시간 입력 → 서버 형식 'YYYY-MM-DDTHH:MM'
 * 브라우저 기본 날짜·시간 입력(연-월-일 표기)보다 "어제 23:10" 처럼 자연스럽게 고르게 하기 위함
 */
function modalAt() {
  const day = addDays(todayStr(), -Number(chipVal('#m-day') || 0));
  return `${day}T${$('#m-time').val() || hhmm(new Date())}`;
}


function renderModal() {
  const t = state.modalType;
  $('.m-sec').addClass('hidden').filter(`[data-for=${t}]`).removeClass('hidden');
  $('#m-at-label').text(t === 'FEED' ? '수유 시작 시각' : '시각');
  $('#m-stool').toggleClass('hidden', chipVal('#m-diaper-type') === 'PEE');
}
$(document).on('click', '[data-open]', function (e) { e.stopPropagation(); openModal($(this).data('open')); });
$('#m-type').on('click', '.chip', function () { state.modalType = $(this).data('v'); renderModal(); });
// 공통 칩 핸들러(document 위임)보다 먼저 실행되므로 선택 상태를 여기서 먼저 반영한 뒤 다시 그림
$('#m-diaper-type').on('click', '.chip', function () {
  $(this).addClass('active').siblings().removeClass('active');
  renderModal();
});
$('[data-step]').on('click', function () {
  const v = Math.max(0, Math.min(500, Number($('#m-ml').val() || 0) + Number($(this).data('step'))));
  $('#m-ml').val(v);
});
// 모든 시트 공통: ✕ 버튼 또는 바깥(어두운 배경) 클릭 시 닫기
$(document).on('click', '[data-close]', function () { $(this).closest('.modal').addClass('hidden'); });
$('.modal').on('click', function (e) { if (e.target === this) $(this).addClass('hidden'); });

/** 종류별 필드를 모아 POST /logs → 똥이면 즉시 건강 판정 결과 표시 */
$('#m-save').on('click', () => {
  // 1. 공통 값: 종류, 시각(오늘/어제/그제 + 시:분), 메모
  const t = state.modalType;
  const at = modalAt();
  const body = { logType: t, at, memo: $('#m-memo').val().trim() || null };
  // 2. 종류별 값 추가
  if (t === 'FEED') {
    Object.assign(body, { feedType: chipVal('#m-feed-type'), amountMl: Number($('#m-ml').val() || 0) });
    if ($('#m-dur').val()) body.durationMin = Number($('#m-dur').val());
  }
  if (t === 'DIAPER') {
    body.diaperType = chipVal('#m-diaper-type');
    if (body.diaperType !== 'PEE') Object.assign(body, { stoolColor: chipVal('#m-color'), stoolState: chipVal('#m-state') });
  }

  // 3. FastAPI 로 저장 → 똥이면 건강 판정 문구, [되돌리기] 5초 표시
  api('POST', `${CARE}/logs`, body)
    .done((r) => {
      $('#modal').addClass('hidden');
      toast(r.judge ? `${r.message} · ${r.judge.message}` : `${ICON[t]} ${r.message}`, undoLog(r.id));
      refreshCurrent();
    })
    .fail((xhr) => toast(errMsg(xhr)));
});

/* ===================================================================== */
/* 기록 탭 (FastAPI)                                                        */
/* ===================================================================== */
// 최근 7일 기록을 날짜별로 그림 (이상 징후 똥은 level 클래스로 색 표시)
function loadLogs() {
  api('GET', `${CARE}/logs?days=7&type=${state.logFilter}`).done((groups) => {
    if (!groups.length) { $('#log-groups').html('<div class="empty-box">기록이 없어요.<br>＋ 기록 추가로 시작해 보세요.</div>'); return; }
    $('#log-groups').html(groups.map((g) => `
      <div class="day-head"><span>${korDate(g.date)}</span>
        <span class="sum">${g.count}건${g.feedMl ? ` · 수유 ${g.feedMl}ml` : ''}</span></div>
      ${g.items.map((i) => `
        <div class="log-item ${i.level || ''}" data-id="${i.id}">
          <div class="tm">${i.start}${i.end ? ` – ${i.end}` : (i.logType === 'SLEEP' ? ' –' : '')}</div>
          <div class="ty">${ICON[i.logType]} ${LABEL[i.logType]}</div>
          <div class="rt">${esc(i.detail)}<button class="del" title="삭제">✕</button><span class="w">${esc(i.writer)}</span></div>
        </div>`).join('')}`).join(''));
  });
}
$('#log-filter').on('click', '.chip', function () { state.logFilter = $(this).data('v'); loadLogs(); });
$('#log-groups').on('click', '.del', function () {
  if (!confirm('이 기록을 삭제할까요?')) return;
  api('DELETE', `${CARE}/logs/${$(this).closest('.log-item').data('id')}`).done(() => { toast('삭제했어요.'); loadLogs(); });
});

/* ===================================================================== */
/* 분석 탭 (FastAPI)                                                        */
/* ===================================================================== */
$('.seg-btn').on('click', function () {
  state.anMode = $(this).data('v');
  $('.seg-btn').removeClass('active').filter(this).addClass('active');
  $('#an-daily').toggleClass('hidden', state.anMode !== 'daily');
  $('#an-weekly').toggleClass('hidden', state.anMode !== 'weekly');
  loadAnalysis();
});

function loadAnalysis() {
  if (state.anMode === 'daily') loadDaily(); else loadWeekly();
}

/** 비교 문구: diff > 0 → "+30ml", 0 → "같음" */
function cmp(cur, avg, unit, label, asMin) {
  if (cur == null || avg == null) return `${label} 데이터 부족`;
  const diff = Math.round((cur - avg) * 10) / 10;
  if (Math.abs(diff) < 0.5) return `${label}과 같음`;
  const v = asMin ? fmtMin(Math.abs(diff)) : `${Math.abs(diff)}${unit}`;
  return `${label} 대비 ${diff > 0 ? '+' : '−'}${v}`;
}
const statCard = (k, v, c) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div><div class="c">${c}</div></div>`;

function loadDaily() {
  state.anDay = state.anDay || todayStr();
  api('GET', `${CARE}/analysis/daily?day=${state.anDay}`).done((r) => {
    const d = r.day, w = r.weekAvg, t = todayStr();
    const rel = d.date === t ? ' · 오늘' : d.date === addDays(t, -1) ? ' · 어제' : '';
    $('#d-title').text(`${korDate(d.date)}${rel}`);
    $('#d-sum-title').text(`${rel ? rel.slice(3) : korDate(d.date)} 요약`);
    $('#d-next').prop('disabled', r.isToday);
    $('#d-stats').html([
      statCard('총 수유량', `${d.feedMl}<small>ml</small>`, cmp(d.feedMl, w.feedMl, 'ml', '주간평균')),
      statCard('수유 횟수', `${d.feedCount}<small>회</small>`, cmp(d.feedCount, w.feedCount, '회', '주간평균') +
        (d.feedRawCount !== d.feedCount ? ` · 기록 ${d.feedRawCount}건` : '')),
      statCard('평균 수유 텀', fmtMin(d.avgFeedGapMin), cmp(d.avgFeedGapMin, w.avgFeedGapMin, '', '주간평균', true)),
      statCard('기저귀 간 횟수', `${d.diaperCount}<small>회</small>`, `💧 오줌 ${d.peeCount} · 💩 똥 ${d.pooCount}`),
      statCard('평균 기저귀 텀', fmtMin(d.avgDiaperGapMin), cmp(d.avgDiaperGapMin, w.avgDiaperGapMin, '', '주간평균', true)),
      statCard('총 수면', fmtMin(d.sleepMin), cmp(d.sleepMin, w.sleepMin, '', '주간평균', true)),
    ].join(''));
  });
}
$('#d-prev').on('click', () => { state.anDay = addDays(state.anDay, -1); loadDaily(); });
$('#d-next').on('click', () => { state.anDay = addDays(state.anDay, 1); loadDaily(); });

/**
 * CSS 막대그래프 (차트 라이브러리 없이)
 * @param {string} sel   그릴 영역
 * @param {Array}  days  7일 데이터
 * @param {Function} segs 하루 → [{cls, value}] 쌓을 구간
 * @param {Function} label 하루 → 막대 위 표시 문자열
 */
function drawBars(sel, days, segs, label) {
  // 1. 하루 합계 → 가장 큰 값을 100% 높이로 두고 비율로 막대 높이 결정
  const totals = days.map((d) => segs(d).reduce((a, s) => a + (s.value || 0), 0));
  const max = Math.max(...totals, 1);
  const last = days.length - 1;   // 마지막 날(오늘)은 진한 색으로 강조
  // 2. 막대 그리기: 구간(오줌/똥 등)은 flex 비율로 쌓음
  $(sel).html(days.map((d, i) => `
    <div class="bar-col ${i === last ? 'cur' : ''}">
      <div class="val">${totals[i] ? label(d) : ''}</div>
      <div class="stack" style="height:${(totals[i] / max) * 100}%">
        ${segs(d).map((s) => `<div class="${s.cls}" style="flex:${s.value || 0}"></div>`).join('')}
      </div>
    </div>`).join(''));
  // x축 날짜 라벨 (다시 그릴 때 이전 라벨 제거 후 추가)
  $(sel).next('.bar-x').remove();
  $(sel).after(`<div class="bar-x">${days.map((d, i) => `<span class="${i === last ? 'cur' : ''}">${shortDate(d.date)}</span>`).join('')}</div>`);
}

function loadWeekly() {
  state.anEnd = state.anEnd || todayStr();
  api('GET', `${CARE}/analysis/weekly?end=${state.anEnd}`).done((r) => {
    const a = r.avg, p = r.lastWeekAvg;
    $('#w-title').text(`${shortDate(r.start)} ~ ${shortDate(r.end)}`);
    $('#w-next').prop('disabled', r.isCurrent);
    $('#w-avg-note').text(`기록 ${a.days}일 기준 · 지난주 ${shortDate(addDays(r.start, -7))}~${shortDate(addDays(r.start, -1))}와 비교`);
    $('#w-stats').html([
      statCard('일평균 수유량', a.feedMl != null ? `${Math.round(a.feedMl)}<small>ml</small>` : '-', cmp(a.feedMl, p.feedMl, 'ml', '지난주')),
      statCard('일평균 수유 횟수', a.feedCount != null ? `${a.feedCount}<small>회</small>` : '-', cmp(a.feedCount, p.feedCount, '회', '지난주')),
      statCard('평균 수유 텀', fmtMin(a.avgFeedGapMin), cmp(a.avgFeedGapMin, p.avgFeedGapMin, '', '지난주', true)),
      statCard('일평균 기저귀', a.diaperCount != null ? `${a.diaperCount}<small>회</small>` : '-', `💧 ${a.peeCount ?? '-'} · 💩 ${a.pooCount ?? '-'}`),
      statCard('평균 수면', fmtMin(a.sleepMin), cmp(a.sleepMin, p.sleepMin, '', '지난주', true)),
    ].join(''));

    $('#c-feed-sub').text(`(ml · 평균 ${a.feedMl != null ? Math.round(a.feedMl) : '-'}ml)`);
    drawBars('#c-feed', r.days, (d) => [{ cls: 'seg-feed', value: d.feedMl }], (d) => d.feedMl);
    $('#c-diaper-sub').text(`(회 · 평균 ${a.diaperCount ?? '-'})`);
    drawBars('#c-diaper', r.days, (d) => [{ cls: 'seg-pee', value: d.peeCount }, { cls: 'seg-poo', value: d.pooCount }],
      (d) => `${d.peeCount}·${d.pooCount}`);
    $('#c-gap-sub').text(`(시간 · 평균 ${fmtMin(a.avgFeedGapMin)})`);
    drawBars('#c-gap', r.days, (d) => [{ cls: 'seg-feed', value: d.avgFeedGapMin }],
      (d) => (d.avgFeedGapMin / 60).toFixed(1));
  });
}
$('#w-prev').on('click', () => { state.anEnd = addDays(state.anEnd, -7); loadWeekly(); });
$('#w-next').on('click', () => {
  const n = addDays(state.anEnd, 7);
  state.anEnd = n > todayStr() ? todayStr() : n;
  loadWeekly();
});

/* ===================================================================== */
/* 설정 탭                                                                 */
/* ===================================================================== */
/* ---------------- 아기 정보 (Express) ---------------- */
/**
 * 생년월일: 년/월/일 선택 박스 (브라우저 날짜 입력기의 연-월-일 표기 대신)
 * 년도는 올해부터 3년 전까지 (서버 검증 범위와 동일), 일은 선택한 달의 마지막 날까지
 */
function fillBirthSelects() {
  const y = new Date().getFullYear();
  const opt = (v, label) => `<option value="${v}">${label}</option>`;
  $('#b-year').html(opt('', '년도') + [0, 1, 2, 3].map((i) => opt(y - i, `${y - i}년`)).join(''));
  $('#b-month').html(opt('', '월') + Array.from({ length: 12 }, (_, i) => opt(i + 1, `${i + 1}월`)).join(''));
  fillBirthDays();
}
function fillBirthDays() {
  const y = Number($('#b-year').val()) || 2024, m = Number($('#b-month').val()) || 1;
  const last = new Date(y, m, 0).getDate();   // 다음 달 0일 = 이번 달 마지막 날
  const prev = $('#b-day').val();
  $('#b-day').html('<option value="">일</option>' +
    Array.from({ length: last }, (_, i) => `<option value="${i + 1}">${i + 1}일</option>`).join(''));
  if (prev && Number(prev) <= last) $('#b-day').val(prev);
}
$('#b-year, #b-month').on('change', fillBirthDays);
function setBirth(dateStr) {
  fillBirthSelects();
  if (!dateStr) return;
  const [y, m, d] = dateStr.split('-').map(Number);
  $('#b-year').val(String(y)); $('#b-month').val(String(m)); fillBirthDays(); $('#b-day').val(String(d));
}
/** 세 칸이 모두 선택됐을 때만 'YYYY-MM-DD', 아니면 null */
function getBirth() {
  const y = $('#b-year').val(), m = $('#b-month').val(), d = $('#b-day').val();
  if (!y || !m || !d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** 헤더에 아기 이름 + D+일수 표시. 설정 탭 입력칸도 함께 채움 */
function loadBaby() {
  return api('GET', `${FAMILY}/baby`).done(({ baby }) => {
    state.baby = baby;
    $('#h-baby').text(baby ? baby.name : '우리 아기');
    $('#h-dday').text(baby && baby.dDay ? `D+${baby.dDay}` : '').toggleClass('hidden', !(baby && baby.dDay));
    $('#b-name').val(baby ? baby.name : '');
    setBirth(baby && baby.birthDate);
    $('#b-weight').val(baby && baby.weightKg != null ? baby.weightKg : '');
  });
}

$('#btn-save-baby').on('click', () => {
  api('PUT', `${FAMILY}/baby`, {
    name: $('#b-name').val().trim(),
    birthDate: getBirth(),
    weightKg: $('#b-weight').val() === '' ? null : Number($('#b-weight').val()),
  }).done((r) => { toast(r.message); loadBaby(); }).fail((xhr) => toast(errMsg(xhr)));
});

function loadSettings() {
  loadBaby();
  // 일시양육자는 보기만 가능 (서버도 403 으로 막음 → 화면은 안내용)
  const readOnly = state.me.role !== 'PRIMARY';
  $('#perm-note').toggleClass('hidden', !readOnly);
  $('#b-name, #b-year, #b-month, #b-day, #b-weight, #s-feed, #s-diaper, #s-merge').prop('disabled', readOnly);
  $('#btn-save-baby, #btn-save-settings').toggleClass('hidden', readOnly);
  $('#s-code').text(state.me.familyCode);
  api('GET', `${FAMILY}/members`).done((list) => {
    $('#s-members').html(list.map((m) =>
      `<li>${esc(m.relation)}<em>${m.role === 'PRIMARY' ? '주양육자' : '일시양육자'}</em></li>`).join(''));
  });
  api('GET', `${CARE}/settings`).done((s) => {
    $('#s-feed').val(String(s.feedIntervalMin));
    $('#s-diaper').val(String(s.diaperIntervalMin));
    $('#s-merge').val(String(s.feedMergeMin));
  });
}
$('#btn-save-settings').on('click', () => {
  api('PUT', `${CARE}/settings`, {
    feedIntervalMin: Number($('#s-feed').val()),
    diaperIntervalMin: Number($('#s-diaper').val()),
    feedMergeMin: Number($('#s-merge').val()),
  }).done((r) => toast(r.message)).fail((xhr) => toast(errMsg(xhr)));
});

// [세션 공유 증빙] FastAPI 가 Redis 에서 읽은 세션 + 응답 서버 헤더 표시
$('#btn-whoami').on('click', () => {
  api('GET', `${CARE}/whoami`).done((res, _s, xhr) => {
    $('#whoami-out').text(`X-Served-By: ${xhr.getResponseHeader('X-Served-By')}\n` + JSON.stringify(res, null, 2));
  });
});

/* ===================================================================== */
/* 시작: 헤더 날짜 + 기존 세션 확인 (새로고침해도 로그인 유지)                  */
/* ===================================================================== */
$(function () {
  $('#h-date').text(korDate(todayStr()));
  api('GET', `${FAMILY}/me`).done(showApp).fail(showEnter);
});
