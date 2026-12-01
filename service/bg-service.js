/* =============================================================================
 * bg-service.js — 실사용 버전의 background 부분 (#19 빈 껍데기)
 *
 * 엔진(recorder-core/bg-core.js) 뒤에 올라간다(background.js 의 importScripts 순서).
 * 테스트 기능이 없다 — 동의 · 참여 번호 · 끝 질문 · 평정 · 설문(10-30 서현). 시작 허락 조건 = 로그인(bg-auth.js).
 * 내보내기(패널 [내보내기])는 엔진 명령이라 그대로 쓴다(10-31 서현).
 *
 * 지금 하는 것: mode 'server'. 로그인 · 시작 허락 · tester 는 bg-auth.js(#30), 자르기 · 보내기는 bg-sink.js(#34).
 *   엔진 start 는 여전히 직전 로그를 지운다 — 그 전에 bg-sink 가 남은 기록을 보낼 상자로 옮긴다.
 *
 * --- 수집 제외 URL (#49) ---------------------------------------------------------
 *   사용자가 웹 설정에서 켠 "수집 제외 URL"(BE GET /settings/collection/excluded-urls, isExcluded 인 것만)을
 *   엔진의 기록 안 할 주소 규칙(VERSION.skipRules, why 'excluded')으로 준다. 맞춰 보는 건 탭(0-core skipMatch).
 *   받은 목록은 'excl' 키에 회원 id 와 같이 둔다 — 서비스 워커가 쉬었다 깨도 · 다음 세션 첫 탭도 바로 쓰게.
 *   지금 로그인한 회원의 목록일 때만 쓴다(다른 회원 = 규칙 없음). 로그아웃 중이면 마지막 회원 목록을 그대로 쓴다 —
 *     (검토 11-06) #95 부터 로그아웃하면 기록이 정지되지만(bg-auth 헤더), 정지가 끝나기 전 잠깐도 제외가 풀리지 않게 그대로 둔다.
 *   다시 받는 때: 'auth' 키가 써짐(연결 · 로그아웃 · 다른 회원 · 팝업 열 때 로그인 확인 · 토큰 재발급 — 기록 여부와 상관없이) ·
 *     새 세션이 시작됨(마지막으로 받은 지 상관없이) · 기록 중 탭을 옮김(다른 탭 · 다른 창, EXCL_SWITCH_MS(1초)에 한 번 —
 *     웹 설정 탭에서 제외를 켜고 그 사이트 탭으로 돌아오면 바로 먹게, 11-06 서현 실측: 블로터를 켜도 그대로였음) ·
 *     기록 중 탭이 규칙을 물었는데(hello · 방송) 마지막으로 받으려 한 지 EXCL_MAX_AGE_MS 가 지남(실패도 한 번으로 침).
 *     받는 중에 회원이 바뀌었으면 그 결과는 버리고 끝난 뒤 한 번 더 받는다.
 *   목록 · 실패 원문이 바뀌었고 기록 중이면 세션 방송을 다시 보낸다 → 탭이 새 규칙으로 다시 맞춰 보고 패널도 바뀐다
 *     (기록 중이던 구간은 segend.reason 'excluded' 로 닫힘, 11-session 헤더). 저장본을 읽기 전에 빈 규칙을 준 적이 있으면 같아도 다시 보낸다.
 *   실패하면 옛 목록을 그대로 쓰고 원문을 skipInfo.err → 디버그 패널 · 서비스 워커 콘솔(조용히 삼키지 않는다).
 *   방송은 기다리지 않는다(serial 에 걸어만 둠) — 시작 허락(exclGate)이 serial 안에서 이 받기를 기다리기 때문(기다리면 서로 막힘).
 *
 * --- 시작 전에 목록 (#95, 12-01 서현) ------------------------------------------------
 *   시작 허락(bg-auth gate → exclGate)이 지금 회원의 목록을 확인한다 — 첫 로그인 직후 빈 목록으로 기록이 시작돼
 *   제외한 사이트가 첫 기록에 들어가던 틈(외부 검토 12-01).
 *   이 회원의 저장본이 있으면 그걸로 바로 시작(새로 받기는 뒤에서). 없으면 받을 때까지 최대 EXCL_GATE_MS 기다리고,
 *   그래도 이 회원 목록이 없으면(실패 · 시간 넘음) 시작 거절 why 'no-excl', 원문은 exclState().gateErr → 팝업 빨간 줄 · 디버그 패널(start/bg 줄).
 * ========================================================================== */
/* global VERSION, S, serial, broadcast, sessionMsg, A, authed, authReady */
'use strict';

const EXCL_PATH = '/settings/collection/excluded-urls';
const K_EXCL = 'excl';                       // { memberId, urls: [표시형 url], at(마지막으로 받은 때), err }
const EXCL_MAX_AGE_MS = 60 * 1000;          // 기록 중 다시 받는 간격 (실패해도 이만큼 쉬고 다시)
const EXCL_SWITCH_MS = 1000;                // 탭을 옮길 때 다시 받는 최소 간격 (설정 탭에서 바꾸고 바로 돌아와도 받게)
let exclSid = null;                         // 마지막으로 받으려 한 때의 세션 — 바뀌면(새 세션) 바로 받음
const EXCL_GATE_MS = 10 * 1000;             // 시작 때 저장본이 없으면 목록을 기다리는 한도 (#95)
let exclGateErr = null;                     // 마지막으로 시작을 거절한 이유 원문 (#95) — 시작하면 지움
let exclTried = 0;                          // 마지막으로 받으려 한 때 (메모리 — 서비스 워커가 깨면 기록 중 첫 물음에 한 번 받음)

let X = { memberId: null, urls: [], at: 0, err: null };
let exclLoaded = false, exclGaveEarly = false;   // 저장본을 읽었나 · 읽기 전에 skipRules 가 빈 규칙을 줬나 (서비스 워커가 막 깸)
const exclReady = chrome.storage.local.get(K_EXCL).then((r) => { if (r[K_EXCL]) X = Object.assign(X, r[K_EXCL]); })
  .finally(() => { exclLoaded = true; });

let exclBusy = null;
function refreshExcluded() {
  if (!exclBusy) {
    exclBusy = fetchExcluded()
      .then((again) => (again ? fetchExcluded() : null))   // 받는 중에 회원이 바뀜 → 새 회원 것으로 한 번 더
      .finally(() => { exclBusy = null; });
  }
  return exclBusy;
}
async function fetchExcluded() {
  exclTried = Date.now();
  exclSid = S.sessionId;
  await exclReady;
  await authReady;
  if (!A) return;
  const who = A.memberId;
  const before = JSON.stringify([X.memberId, X.urls, X.err]);
  const moved = () => !!A && A.memberId !== who;             // 기다리는 사이 다른 회원 → 버리고 다시 (로그아웃이면 그냥 버림)
  try {
    const d = await authed(EXCL_PATH);
    const list = d && Array.isArray(d.excludedUrls) ? d.excludedUrls : null;
    if (!list) throw new Error(`GET ${EXCL_PATH}: 응답에 excludedUrls 가 없음`);
    if (!A || A.memberId !== who) return moved();
    X = { memberId: who, urls: list.filter((i) => i && i.isExcluded && typeof i.url === 'string').map((i) => i.url),
      at: Date.now(), err: null };
  } catch (e) {
    if (moved()) return true;                                // authed 가 "다른 회원으로 바뀜"을 던진 경우
    X = Object.assign({}, X, { err: `수집 제외 URL 받기 실패: ${(e && e.message) || e}` });   // 옛 목록은 그대로
    console.warn('[RBC]', X.err);
  }
  await chrome.storage.local.set({ [K_EXCL]: X });
  if (JSON.stringify([X.memberId, X.urls, X.err]) !== before || exclGaveEarly) {
    exclGaveEarly = false;
    if (S.recording) serial(() => (S.recording ? broadcast(sessionMsg()) : null)).catch((e) => console.warn('[RBC] 수집 제외 방송', e));
  }
  return false;
}

// 시작 허락 (#95, bg-auth gate 가 serial 안에서 부른다). null = 허락, 'no-excl' = 이 회원 목록이 없어 거절
async function exclGate() {
  await exclReady;
  await authReady;
  if (!A) return null;                                       // 로그인 거절은 gate 가 먼저 한다
  if (X.memberId === A.memberId) {                           // 저장본 있음 → 바로 시작, 새로 받기는 뒤에서
    refreshExcluded().catch((e) => console.warn('[RBC] 수집 제외 URL', e));
    exclGateErr = null;
    return null;
  }
  let timer;
  const late = new Promise((res) => { timer = setTimeout(() => res('late'), EXCL_GATE_MS); });
  const r = await Promise.race([refreshExcluded().then(() => 'done', (e) => e), late]);
  clearTimeout(timer);
  if (A && X.memberId === A.memberId) { exclGateErr = null; return null; }
  exclGateErr = r === 'late' ? `수집 제외 목록을 ${EXCL_GATE_MS / 1000}초 안에 못 받음`
    : r instanceof Error ? `수집 제외 목록 받기 실패: ${r.message || r}` : (X.err || '수집 제외 목록을 못 받음');
  console.warn('[RBC] 시작 거절', exclGateErr);
  return 'no-excl';
}
function exclState() { return { gateErr: exclGateErr }; }

function exclMine() { return X.memberId != null && (!A || X.memberId === A.memberId); }   // 로그아웃 중 = 마지막 회원 목록

Object.assign(VERSION, {
  mode: 'server',
  skipRules() {
    if (!exclLoaded) exclGaveEarly = true;
    if (S.recording && A && (!exclLoaded || exclSid !== S.sessionId || Date.now() - exclTried > EXCL_MAX_AGE_MS)) {
      refreshExcluded().catch((e) => console.warn('[RBC] 수집 제외 URL', e));
    }
    return exclMine() ? X.urls.map((url) => ({ url, why: 'excluded' })) : [];
  },
  skipInfo() {
    return { kind: '수집 제외 URL', n: exclMine() ? X.urls.length : 0, at: exclMine() ? X.at : 0,
      err: X.err, mine: exclMine() };
  },
});

// 기록 중 탭 · 창을 옮기면 다시 받는다 (헤더). 리스너는 최상위 동기 등록 — 서비스 워커를 깨운다.
function exclOnSwitch() {
  if (S.recording && A && Date.now() - exclTried > EXCL_SWITCH_MS) {
    refreshExcluded().catch((e) => console.warn('[RBC] 수집 제외 URL', e));
  }
}
chrome.tabs.onActivated.addListener(() => exclReady.then(exclOnSwitch));
chrome.windows.onFocusChanged.addListener((w) => { if (w !== chrome.windows.WINDOW_ID_NONE) exclReady.then(exclOnSwitch); });

// 로그인이 바뀌면(연결 · 로그아웃 · 다른 회원) 다시 받는다. 리스너는 최상위 동기 등록.
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.auth) refreshExcluded().catch((e) => console.warn('[RBC] 수집 제외 URL', e));
});
