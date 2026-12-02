/* =============================================================================
 * popup.js — 실사용 버전 기록 제어 (popup.html 전용)
 *
 * background 에 요청만 한다 (규칙 3). 시작/정지의 실제 반영은 background 방송이고,
 * 이 화면은 1초마다 status 를 다시 읽어 그린다 — 낙관적으로 먼저 바꾸지 않는다.
 *
 * 기록 시작 · 정지는 한 번 누르면 된다 (#40, 11-05 서현). 시작이 지우는 건 이 브라우저의 원본 로그뿐이고,
 *   그 전에 남은 기록을 마지막 청크로 잘라 보낼 상자에 옮긴다(bg-sink beforeStart) — 사용자가 잃는 것이 없어 경고하지 않는다.
 *   (데이터 수집 버전은 내보내기 전 기록이 진짜 사라지므로 두 번 누르기가 남아 있다.)
 *
 * 기록 시작 뒤 "본문 준비 중": 데이터 수집 버전 popup.js 와 같은 규칙(#19 서현 요청). 시작을 누르면 바로 닫지 않고
 *   이 탭에 ping 을 보내 기록이 실제로 시작되면(recording && !settling) 닫힌다.
 *   ping 실패(기록 못 하는 화면) · PREP_MAX_MS 지남은 닫지 않고 이유를 빨간 줄에 남긴다(#96 — 전엔 말없이 닫혔다).
 *
 * 디버그 패널 보이기는 데이터 수집 버전의 참여 정보 페이지와 같은 키(chrome.storage.local 'ui:panel')에
 *   직접 쓴다. 11-session 이 그 키를 보고 패널을 켠다. 실사용 버전에는 그 페이지가 없어 여기 둔다.
 *
 * 로그인(#30): status 의 login 이 없으면 로그인 화면(v-login)만 보인다. 로그인 실패 원문(loginErr)은 화면 아래 빨간 줄,
 *   알림(loginNote, 예: 팝업을 저절로 못 엶)은 회색 줄. 열릴 때마다 whoami 로 로그인 확인을 건다. [로그아웃]은 회원 줄 옆.
 *
 * 서버 전송(#34): status 의 sink 로 "보낼 청크 N개 · 마지막 자름 #n · 안 자른 기록 K건" 회색 줄,
 *   그 아래 "보냄 #n · N초 전" (지운 청크가 있으면 그 수), 자르기 · 보내기 실패 원문은 빨간 줄.
 *   로그아웃 화면에도 못 보낸 청크 수를 띄운다(로그인하면 보냄).
 *   마지막 청크를 만든 뒤에 늦게 와서 청크에 못 넣은 기록이 있으면 그 수도 띄운다(정지 뒤 조용해질 때까지 최대 약 35초 기다림).
 *   [이 브라우저의 기록 지우기](#95, 전 #40 [보내지 않은 청크 지우기]): 보낼 청크나 원본 기록이 있을 때만 보인다. 원본 로그까지 지운다(clearLocal). 두 번 눌러야 지운다. 기록 중 · 마지막 청크 만드는 중엔
 *   막혀 있고 이유가 버튼 글자로 보인다. background 도 같은 조건으로 다시 거절한다(화면만 믿지 않는다).
 * [웹에서 내 기록 보기](#40): 로그인 화면엔 없다. status 의 web 주소(웹의 내 세션 목록)를 이 창이 직접 새 탭으로 연다(분석 상태 확인용).
 *   background 명령으로 보내면 기록 시작 직후 줄(serial)에 밀려 늦게 열려서 직접 연다(11-06 서현).
 *
 * 기록 안 하는 사이트(#49): 기록 중인데 지금 탭이 무한 스크롤 · 수집 제외 사이트면(status.skipTabs[이 탭]) "기록 일시 정지" +
 *   이유 태그 · 설명, [기록 정지] 아래에 "아예 멈춤 / 다른 탭으로 가면 이어짐" 안내. 기록 시작을 이 탭에서 눌렀으면 본문 준비를
 *   기다리지 않고 바로 닫는다(ping 의 skip) — 페이지 아래 가운데 알림이 보이게.
 *
 * 팝업 속도 재기(#66, 11-09 서현 — 버튼을 누르면 버벅임): 팝업이 열릴 때마다 "열림 → 스크립트 시작 · 첫 화면 N ms" 와
 *   background 응답 시간(status 첫 번째 · 최근 · 최대, whoami)을 재서 chrome.storage.local 'ui:popupPerf' 에 쓴다.
 *   팝업에는 안 띄운다(보기 흉함, 11-09 서현) — 디버그 패널이 11-session 을 거쳐 받아 한 줄로 보여 준다.
 *   열림 = 팝업 문서가 만들어진 때(performance.now() 의 0). background 응답이 크면 서비스 워커 깨우기 · 줄(serial) 대기,
 *   작으면 팝업 그리기나 크롬 쪽 — 원인을 숫자로 가른 뒤 고친다. 기록 데이터와 무관.
 *
 * 첫 기록 전 수집 안내(#95): status.notice.ok 가 아니면 [기록 시작]이 안내 카드(v-notice)를 연다. [확인하고 기록 시작] =
 *   noticeOk → start. 확인 전 시작은 background 가 거절한다(why 'no-notice') — 이 화면은 그걸 먼저 보여 줄 뿐.
 *   기록 화면 아래 "수집 안내 확인함 · 날짜 [수집 안내 보기]"로 언제든 다시 볼 수 있다(그때 카드는 시작 없이 [닫기]만).
 *
 * 수집 제외 목록을 못 받아 시작이 거절되면(why 'no-excl', #95) 쉬운 말 + status.excl.gateErr 원문을 빨간 줄에.
 *
 * 화면은 기본이 '불러오는 중…' 이고 첫 render 가 지운다. 스크립트가 안 뜨면 그 문구에서
 * 멈춰 보인다 (빈 화면으로 조용히 실패하지 않게).
 * ========================================================================== */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const K_PANEL = 'ui:panel';

  // 팝업 속도 재기 (#66). 숫자는 ms, 열림(performance.now() 0) 기준. 패널이 읽도록 저장만 한다.
  const K_PERF = 'ui:popupPerf';
  const perf = { script: Math.round(performance.now()), first: null, st0: null, st: [], whoami: null };
  let perfSaved = 0;
  function savePerf(force) {
    if (!force && Date.now() - perfSaved < 5000) return;   // 열려 있는 동안은 5초에 한 번만 쓴다
    perfSaved = Date.now();
    const s = perf.st;
    chrome.storage.local.set({ [K_PERF]: {
      at: Date.now(), script: perf.script, first: perf.first, st0: perf.st0,
      last: s.length ? s[s.length - 1] : null, max: s.length ? Math.max(...s) : null, n: s.length, whoami: perf.whoami,
    } }).catch((e) => console.warn('[RBC] 팝업 속도 저장 실패', K_PERF, e));   // 디버그용 — 참가자 팝업엔 안 띄움 (#66 검토)
  }

  async function bg(msg) {
    let r;
    try {
      r = await chrome.runtime.sendMessage(msg);
    } catch (e) {
      throw new Error(`확장과 연결되지 않았습니다. (${msg.rbc}: ${e.message || e})`);
    }
    if (r == null) throw new Error(`확장이 응답하지 않았습니다. (${msg.rbc}: no-reply)`);
    if (r.ok === false) throw new Error(`처리하지 못했습니다. (${msg.rbc}: ${r.why})`);
    return r;
  }

  function show(text) {
    $('msg').textContent = text || '';
    $('msg').hidden = !text;
  }

  let st = null;
  let preparing = false;      // 기록 시작 뒤 본문 준비 중 (이 창이 닫히기 전까지)
  let tabId = null;           // 지금 창의 활성 탭 — 본문 준비 확인(ping) 대상
  let noticeMode = null;      // 안내 카드: null 닫힘 · 'start' 확인하면 시작 · 'view' 다시 보기 (#95)

  function render() {
    $('loading').hidden = true;
    $('test-server').textContent = st.testServer ? `시험 서버에 연결됨: ${st.testServer}` : '';
    $('test-server').hidden = !st.testServer;
    // 로그인 전이면 로그인 화면만 (#30). 기록 중에 웹에서 로그아웃됐으면 정지할 수 있게 기록 화면을 그대로 둔다.
    const needLogin = !st.login && !st.recording;
    $('v-login').hidden = !needLogin;
    $('v-main').hidden = needLogin;
    for (const id of ['login-err', 'main-err']) {
      $(id).textContent = st.loginErr || '';
      $(id).hidden = !st.loginErr;
    }
    $('who').textContent = st.login ? `회원 ${st.login.memberId} 로그인됨` : '로그아웃됨 — 이 기록은 시작 때 회원으로 남아요';
    $('btn-logout').hidden = !st.login;
    for (const id of ['main-note', 'login-note']) {          // 로그아웃돼 기록을 멈춘 알림(#95)은 로그인 화면에도
      $(id).textContent = st.loginNote || '';
      $(id).hidden = !st.loginNote;
    }
    const k = st.sink;
    $('login-sink').textContent = k && k.queued ? `보내지 못한 청크 ${k.queued}개가 있어요 — 로그인하면 보내요 (3일 지나면 지워져요)` : '';
    $('login-sink').hidden = !(k && k.queued);
    if (needLogin) { $('v-notice').hidden = true; return; }
    if (st.recording && noticeMode === 'start') noticeMode = null;   // 다른 곳(웹)에서 시작됨 — 정지 뒤 카드가 다시 뜨지 않게
    const noticeOn = !!noticeMode && !st.recording;
    $('v-notice').hidden = !noticeOn;
    $('v-main').hidden = noticeOn;
    $('btn-notice-ok').hidden = noticeMode !== 'start';
    $('notice-privacy').href = st.privacy || '#';
    const n = st.notice;
    $('notice-at').textContent = n && n.ok ? `수집 안내 확인함 · ${new Date(n.at).toLocaleString()}` : '수집 안내를 아직 확인하지 않았어요';
    renderSink(k);
    const sk = st.recording && tabId != null && st.skipTabs ? st.skipTabs[tabId] : null;   // 기록 안 하는 사이트 (#49)
    $('dot').classList.toggle('on', st.recording && !sk);
    $('state').textContent = sk ? '기록 일시 정지' : st.recording ? '기록 중' : '기록 대기';
    $('pause').hidden = !sk;
    $('pause-tag').textContent = sk ? sk.label : '';
    $('pause-note').textContent = sk ? sk.note || '' : '';
    $('stop-hint').hidden = !sk;
    $('meta').textContent = st.records > 0 ? `글 ${st.pages}개 · 유닛 ${st.units}개 · 기록 ${st.records}건` : '';
    const btn = $('btn-rec');
    btn.className = st.recording ? '' : 'primary';
    btn.textContent = st.recording ? '기록 정지' : '기록 시작';
    if (preparing) {
      $('dot').classList.remove('on');
      $('state').textContent = '본문 준비 중…';
      $('meta').textContent = '페이지가 다 그려질 때까지 잠깐 기다려요. 이 창이 저절로 닫히면 그때부터 읽으세요.';
      $('btn-rec').disabled = true;
    }
  }

  function ago(iso) {
    const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
    return s < 60 ? `${s}초 전` : `${Math.floor(s / 60)}분 전`;
  }

  function renderSink(k) {
    if (!k) { $('sink').textContent = ''; $('sink-err').hidden = true; return; }
    const parts = [`보낼 청크 ${k.queued}개 (${Math.ceil(k.queuedBytes / 1024)}KB)`];
    if (k.lastN) parts.push(`마지막 자름 #${k.lastN}${k.finalDone ? ' (마지막 청크)' : ''}${k.lastCutAt ? ' · ' + ago(k.lastCutAt) : ''}`);
    if (k.uncut) parts.push(`안 자른 기록 ${k.uncut}건`);
    if (k.late) parts.push(`마지막 청크 뒤에 늦게 와서 빠진 기록 ${k.late}건`);
    $('sink').textContent = '서버 전송: ' + parts.join(' · ');
    const sent = [];
    if (k.lastSent) sent.push(`보냄 #${k.lastSent.n}${k.lastSent.duplicate ? ' (서버에 이미 있었음)' : ''} · ${ago(k.lastSent.at)}`);
    if (k.waiting) sent.push(k.waiting);
    if (k.dropped && k.dropped.other) sent.push(`다른 회원 청크 ${k.dropped.other}개 지움`);
    if (k.dropped && k.dropped.expired) sent.push(`3일 지난 청크 ${k.dropped.expired}개 지움`);
    if (k.dropped && k.dropped.missing) sent.push(`내용이 없어 뺀 청크 ${k.dropped.missing}개`);
    $('sink-sent').textContent = sent.join(' · ');
    $('sink-sent').hidden = !sent.length;
    const errs = [k.err && `청크 자르기 실패: ${k.err}`, k.sendErr && `보내기 실패: ${k.sendErr}`].filter(Boolean);
    $('sink-err').textContent = errs.join(' / ');
    $('sink-err').hidden = !errs.length;
    renderClear(k);
  }

  // [이 브라우저의 기록 지우기] (#95, 전 #40 보내지 않은 청크 지우기): 보낼 청크나 브라우저 원본 기록이 있을 때만.
  //   기록 중 · 마지막 청크 만드는 중엔 막고 이유를 버튼에.
  function renderClear(k) {
    const btn = $('btn-clear');
    if (!k.queued && (st.recording || !(st.records > 0))) { disarmClear(); btn.hidden = true; return; }   // 기록 중 원본만 있으면 숨김
    btn.hidden = false;
    const why = st.recording ? '기록 중에는 지울 수 없어요' : k.cutting ? '마지막 청크를 만드는 중이에요 — 잠시 뒤 지울 수 있어요' : null;
    if (why) disarmClear();
    btn.disabled = !!why;
    if (clearTimer) return;
    btn.className = 'small';
    btn.textContent = why || '이 브라우저의 기록 지우기';
  }

  async function refresh() {
    try {
      const t0 = performance.now();
      st = await bg({ rbc: 'status' });
      perf.st.push(Math.round(performance.now() - t0));
      if (perf.st.length > 60) perf.st.shift();          // 최근 1분만 (첫 번째는 따로 남김)
      const firstNow = perf.first == null;
      render();
      if (firstNow) { perf.first = Math.round(performance.now()); perf.st0 = perf.st[0]; }   // 첫 화면 = 첫 status 를 그린 뒤
      savePerf(firstNow);
    } catch (e) {
      show(e.message);
    }
  }

  $('btn-rec').addEventListener('click', async () => {
    if (!st) return;
    show(null);
    try {
      if (st.recording) {
        await bg({ rbc: 'stop', reason: 'user' });
      } else if (!st.notice || !st.notice.ok) {
        noticeMode = 'start';             // 첫 기록 전 수집 안내 (#95) — 확인하면 시작
        render();
        return;
      } else {
        await bg({ rbc: 'start' });
        waitReady();                      // 본문 준비가 끝나면 닫힌다 — 시작 = 페이지로 돌아감
        return;
      }
    } catch (e) {
      await showStartErr(e);
    }
    await refresh();
  });

  // 시작 거절 문구 (#95). 수집 제외 목록을 못 받아 거절(no-excl)이면 쉬운 말 + background 가 남긴 원문
  async function showStartErr(e) {
    if (/: no-notice\)/.test(e.message)) { noticeMode = 'start'; show(null); if (st) render(); return; }   // 안내 판이 바뀐 직후 등 — 카드로
    if (!/: no-excl\)/.test(e.message)) { show(e.message); return; }
    let raw = '';
    try { const s2 = await bg({ rbc: 'status' }); raw = s2.excl && s2.excl.gateErr ? ` (${s2.excl.gateErr})` : ''; } catch (e2) { raw = ` (${e2.message})`; }
    show(`수집 제외 사이트 목록을 서버에서 받지 못해 기록을 시작하지 않았어요. 인터넷 연결을 확인하고 다시 눌러 주세요.${raw}`);
  }

  // 수집 안내 (#95): [확인하고 기록 시작] = 확인 저장 → 시작. 저장이 실패하면 시작하지 않는다(원문은 빨간 줄)
  $('btn-notice-ok').addEventListener('click', async () => {
    show(null);
    $('btn-notice-ok').disabled = true;
    try {
      await bg({ rbc: 'noticeOk' });
      await bg({ rbc: 'start' });
      noticeMode = null;
      waitReady();
      return;
    } catch (e) {
      await showStartErr(e);
    }
    $('btn-notice-ok').disabled = false;
    await refresh();
  });
  $('btn-notice-cancel').addEventListener('click', () => { noticeMode = null; show(null); if (st) render(); });
  $('btn-notice-view').addEventListener('click', () => { noticeMode = 'view'; if (st) render(); });
  $('notice-privacy').addEventListener('click', async (ev) => {
    ev.preventDefault();
    try {
      if (!st || !st.privacy) throw new Error('주소를 아직 못 받았습니다 — 잠시 뒤 다시 눌러 주세요');
      await chrome.tabs.create({ url: st.privacy });
    } catch (e) {
      show(`개인정보처리방침을 열지 못했습니다. (${e.message || e})`);
    }
  });

  // 보내지 않은 청크 지우기 (#40): 두 번 눌러야 지운다(기록 시작과 같은 방식). 지운 수는 따로 남기지 않는다(11-05 서현).
  let clearTimer = null;
  function disarmClear() { clearTimeout(clearTimer); clearTimer = null; }
  $('btn-clear').addEventListener('click', async () => {
    if (!st || !st.sink) return;
    show(null);
    if (!clearTimer) {
      const btn = $('btn-clear');
      btn.className = 'small armed';
      const q = st.sink.queued;
      btn.textContent = q ? `한 번 더 누르면 지워요 — 아직 안 보낸 청크 ${q}개는 서버로 가지 않아요` : '한 번 더 누르면 이 브라우저에 남은 기록을 지워요';
      clearTimer = setTimeout(() => { clearTimer = null; if (st) render(); }, 4000);
      return;
    }
    disarmClear();
    try {
      await bg({ rbc: 'clearLocal' });
    } catch (e) {
      show(e.message);
    }
    await refresh();
  });

  // 로그인하러 가기 (#30): background 가 웹 연결 페이지를 새 탭으로 연다. 새 탭이 앞에 오며 이 창은 닫힌다.
  $('btn-login').addEventListener('click', async () => {
    show(null);
    try {
      await bg({ rbc: 'login' });
    } catch (e) {
      show(e.message);
    }
  });

  // 웹에서 내 기록 보기 (#40): 웹의 내 세션 목록을 직접 새 탭으로 연다(background 줄을 기다리지 않게). 새 탭이 앞에 오며 이 창은 닫힌다.
  $('btn-web').addEventListener('click', async () => {
    show(null);
    try {
      if (!st || !st.web) throw new Error('웹 주소를 아직 못 받았습니다 — 잠시 뒤 다시 눌러 주세요');
      await chrome.tabs.create({ url: st.web });
    } catch (e) {
      show(`웹을 열지 못했습니다. (${e.message || e})`);
    }
  });

  // 로그아웃 (#30): background 가 토큰을 지우고 서버에 알린다. 화면은 다음 status 에서 로그인 화면으로 바뀐다.
  $('btn-logout').addEventListener('click', async () => {
    show(null);
    try {
      await bg({ rbc: 'logout' });
    } catch (e) {
      show(e.message);
    }
    await refresh();
  });

  // 기록 시작 뒤: 이 탭이 실제로 기록을 시작할 때까지 기다렸다 닫는다 (데이터 수집 popup.js 와 같은 값).
  //   페이지 쪽 최대 대기(SETTLE_MAX_MS 6초)보다 길게 — 그 안에 대개 풀린다.
  const PREP_MAX_MS = 8000, PREP_POLL_MS = 300;
  // #96 본문 준비를 못 끝내고 멈춤 — 이유를 보여 주고 버튼을 되살린다(창은 사용자가 닫는다). 원문(err)이 있으면 같이
  function prepDone(text, err) {
    preparing = false;
    $('btn-rec').disabled = false;
    show(err ? `${text} (${err.message || err})` : text);
    if (st) render();
  }
  function waitReady() {
    preparing = true;
    if (st) render();
    const t0 = Date.now();
    let misses = 0;                                    // ping 연속 실패 — 막 새로고침한 탭은 잠깐 답이 없다 (#96 검토)
    const poll = async () => {
      let r = null, err = null;
      try { if (tabId != null) r = await chrome.tabs.sendMessage(tabId, { rbc: 'ping' }); } catch (e) { r = null; err = e; }
      if (r && r.ok && (r.skip || (r.recording && !r.settling))) { window.close(); return; }
      // #96 그냥 닫지 않고 이유를 한 줄 남긴다. 기록은 시작됐으니 다른 탭에서는 이어진다
      if (!r || !r.ok) misses++; else misses = 0;
      if (misses >= 4) { prepDone('이 탭은 기록할 수 없는 화면이에요(크롬 설정 · 확장 화면 · 새로 연 빈 탭 등). 글이 있는 탭으로 가면 기록이 이어져요.', err); return; }
      if (Date.now() - t0 > PREP_MAX_MS) { prepDone(`본문을 ${PREP_MAX_MS / 1000}초 안에 못 찾았어요. 글이 다 뜨면 이어서 찾아요 — 디버그 패널에서 상태를 볼 수 있어요.`); return; }
      setTimeout(poll, PREP_POLL_MS);
    };
    setTimeout(poll, PREP_POLL_MS);
  }

  chrome.tabs.query({ active: true, currentWindow: true })
    .then(([t]) => { tabId = t ? t.id : null; })
    .catch((e) => show(`지금 탭을 찾지 못했습니다. (tabs.query: ${e.message || e})`));

  chrome.storage.local.get(K_PANEL)
    .then((r) => { $('f-panel').checked = r[K_PANEL] === true; })
    .catch((e) => show(`설정을 읽지 못했습니다. (ui:panel: ${e.message || e})`));
  $('f-panel').addEventListener('change', async () => {
    try {
      await chrome.storage.local.set({ [K_PANEL]: $('f-panel').checked });
    } catch (e) {
      show(`설정을 저장하지 못했습니다. (ui:panel: ${e.message || e})`);
    }
  });

  // 열릴 때마다 로그인이 아직 살아 있는지 서버에 확인 (#30). 결과는 1초 status 에 나온다.
  const tw = performance.now();
  bg({ rbc: 'whoami' }).then(() => { perf.whoami = Math.round(performance.now() - tw); savePerf(true); }).catch((e) => show(e.message));
  refresh();
  setInterval(refresh, 1000);
})();
