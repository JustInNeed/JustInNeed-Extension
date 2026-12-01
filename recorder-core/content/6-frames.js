/* =============================================================================
 * 6-frames.js — 프레임 간 통신 · primary 선출 · export 저장
 *
 * 소유: isPrimary, primaryTag, seenMsg, scanBucket/Timer/Tries
 * 의존(직접 호출): 0-core, 1-stream(rootInfo), 2-units, 5-recorder
 * 발행: cmd:*, primary:changed, scan:progress, scan:failed, scan:done, scan:late(#93 마감 뒤 답 — 패널 진단용),
 *       frames:out(#93 → 11-session 중계)
 * 구독: units:scanned, units:list, stat, export:ready,
 *       focus:broadcast, settle:empty
 *
 * --- export 는 여기서 저장만 한다 --------------------------------------------
 *   세션 bundle 은 background 가 만들고 11-session(최상위)이 받아 export:ready
 *   로 흘린다. 여기는 최상위에서 파일로 떨어뜨리기만 한다. 전에는 primary 의
 *   recorder 가 payload 를 만들어 최상위로 중계했는데, 그 경로는 없어졌다.
 *
 * --- 이 레이어가 하는 일 ----------------------------------------------------
 *   버스는 프레임 안에서만 돈다. 프레임 경계를 넘는 건 background 중계뿐이고(#93 — 전에는
 *   window.postMessage 라 페이지 스크립트가 흉내 · 엿보기를 할 수 있었다), 그 변환을 여기서만 한다.
 *   보내기 = frames:out 발행(11-session 이 background 로) · 받기 = receive()(11-session 이 부름).
 *   밖에서 들어온 명령은 cmd:* 로 풀어 버스에 흘리고,
 *   안에서 나가는 사실(stat, units:list)은 최상위로 중계한다.
 *
 * --- 왜 명령을 해석하지 않는가 ----------------------------------------------
 *   전에는 handleCmd 하나가 청킹·녹화·오버레이·패널을 전부 직접 호출했다.
 *   전송 계층이 도메인 로직을 전부 알고 있으니, 통신 코드를 건드릴 때마다
 *   전 기능을 다시 검증해야 했다.
 *   지금은 "누가 primary인가"만 알고, 나머지는 각 모듈이 자기 명령을 구독한다.
 *   그래서 각 모듈은 primary 개념 자체를 몰라도 된다.
 *
 * --- 대기 중 조용히 (#96, 실사용 버전) ------------------------------------------------
 *   quiet = 기록 전 · 정지 뒤에는 저절로 도는 스캔(부팅 첫 스캔 · 7-observer 복구 · 재시도)을 하지 않는다.
 *   켜고 끄는 건 11-session(세션 방송 · hello 답의 mode 가 'server' 이고 기록 중이 아님 = 조용히). 데이터 수집 버전은 늘 꺼짐 = 전과 같다.
 *   null = 아직 모름(hello 답 전) → 전처럼 돈다(본문을 놓치지 않게).
 *   부팅 첫 스캔(bootScan, 10-boot)이 조용할 때 오면 붙잡아 두고, 기록이 시작돼 조용함이 풀리면 그때 돈다.
 *   SPA 주소가 바뀐 뒤 스캔(11-session checkUrl)도 bootScan 을 거친다 — 대기 중이면 붙잡아 둔다(#96 검토).
 *   손으로 부른 스캔(패널 [스캔] · 팝업 ping)은 막지 않는다(디버그 예외). 손 스캔을 하면 미뤄 둔 표시는 지운다.
 *
 * --- primary 선출 -----------------------------------------------------------
 *   전 프레임에 주입된 뒤 각자 스캔하고, 유닛이 가장 많은 프레임 1개를 고른다.
 *   (네이버 블로그: 본문이 #mainFrame iframe 안 → 그 프레임이 primary)
 *   예외(#47): 짧은 기사에서 광고 · 위젯 iframe 이 유닛으로 이기면 최상위를 고른다 → 아래 pickNew.
 *   패널은 최상위 프레임에만 뜨므로, primary 가 iframe 이면 통계·목록·payload 가
 *   전부 이 중계를 타고 올라온다.
 * ========================================================================== */
(() => {
  'use strict';
  const RBC = window.RBC;
  if (!RBC || RBC.dup) return;
  const { CFG, bus, IS_TOP, TAG } = RBC;

  // --- 소유 상태 ---
  let isPrimary = IS_TOP;      // 선출 전까지의 잠정값. 단일 프레임 페이지면 이게 맞다.
  let primaryTag = null;
  const seenMsg = new Set();

  let scanBucket = [];
  let scanTimer = null;
  let scanTries = 0;
  let scanNo = 0;              // 최상위: 지금 스캔 번호. 같은 번호의 답만 모은다(#93 — 앞 스캔의 늦은 답이 섞이지 않게)
  let lastScanNo = 0;          // 이 프레임이 받은 마지막 scan 명령 번호 (답에 싣는다)
  // 답 도착 시간 (#93 청크 4): 스캔 시작부터 몇 ms 만에 왔는지 후보마다 패널에 보인다. 마감(SCAN_COLLECT_MS) 뒤에 온
  //   같은 스캔의 답은 뽑기에 안 넣고 scan:late 로 패널에만 알린다 — iframe 이 답을 안 한 건지 늦게 한 건지 가르려고.
  //   이미 정한 primary · 시작한 기록은 바꾸지 않는다(진단용). 중계가 background 를 거치므로 마감 여유를 실측하려는 것.
  //   늦은 답은 한 "스캔 주기"(손으로 · 처음 부른 doScan 부터 그 재시도 · 다시 뽑기까지) 동안 모아 scan:done 에도 싣는다 —
  //   "첫 시도엔 늦었고 재시도에서 잡혔다"(블로그 PC 에서 보고 싶은 경우)가 화면에 남게. 앞 스캔 번호의 아주 늦은 답도 이 주기 안이면 보인다.
  //   최상위(본 페이지) 후보의 ms 는 중계 시간이 아니라 자기 스캔(rescan) 계산 시간이다 — 자기 답은 send 안에서 바로 모인다.
  let quiet = null;            // #96 대기 중 조용히: true 조용히 · false 전처럼 · null 아직 모름(전처럼)
  let bootHeld = false;        // 조용할 때 온 부팅 첫 스캔 — 조용함이 풀리면 돈다
  let scanAt = 0;
  let scanOpen = false;        // 지금 답을 모으는 중인가 (마감 전)
  const scanStarts = new Map(); // 이번 주기의 스캔 번호 → 시작 시각
  let lateLog = [];            // 이번 주기의 늦은 답

  // 선출 전에 온 start 보관 (#93, iframe 만). 중계라 순서는 지켜질 것(예상)이지만, primary 보다 start 가 먼저 오면
  //   이 프레임은 아직 primary 가 아니라 start 를 버리게 된다 → primary 를 한 번도 못 받은 iframe 은 들고 있다가
  //   primary 를 받을 때 그게 자기면 적용한다. 정지 · 이동(stop) · 새 start(세션 교체)가 오면 버린다 —
  //   안 버리면 start → stop → primary 순서에서 정지한 기록이 다시 시작된다.
  let primaryKnown = IS_TOP;
  let heldStart = null;

  // 명령을 받는 프레임 범위 = 예전 전달 사슬 그대로 (#93, 12-01 서현 "본문 뽑기가 어긋나면 큰일").
  //   예전엔 명령을 부모 프레임이 자식에게 하나씩 다시 전달했다 → 확장이 없는 프레임(about:blank · srcdoc —
  //   manifest match_about_blank:false) 아래의 프레임은 명령을 못 받아 primary 후보도 아니었다(광고 wrapper 안 광고 등).
  //   background 중계는 탭의 모든 프레임에 보내므로 그대로 두면 그런 프레임이 처음으로 후보가 돼 광고가 본문을 이길 수 있다.
  //   그래서 부모 프레임이 명령을 처리할 때마다 자식들에게 "연결됨" 표시(내용 없음)만 postMessage 로 보내고,
  //   그걸 진짜 부모(e.source === window.parent)에게서 받은 프레임만 명령을 처리한다. 받기 전 명령은 잠깐(REACH_WAIT_MS) 들고 있다가
  //   표시가 오면 받은 순서대로 처리한다(중계와 표시 중 무엇이 먼저 올지 몰라서). 끝내 안 오면 버린다 = 예전에 못 받던 프레임.
  //   표시에는 명령 · sessionId · 검색어가 없다. 페이지가 흉내 내 봐야 자기 iframe 을 후보로 만드는 것뿐이고,
  //   그건 페이지가 광고를 그냥 보통 iframe 으로 넣어도 되는 일이라 새로 생기는 힘이 없다.
  //   확장이 없는 프레임은 답(stat 등)도 안 보낸다 — 예전과 달리 background 를 거치므로 쓸데없이 깨우지 않게.
  const REACH_WAIT_MS = 3000;
  let reachable = IS_TOP;
  let waiting = [];             // 연결 표시 전에 온 명령 { m, at }
  function pingChildren() {
    for (let i = 0; i < window.frames.length; i++) {
      try { window.frames[i].postMessage({ __rbcReach: 1 }, '*'); } catch (e) { /* 닫힌 프레임 */ }
    }
  }
  function run(m) {
    handleCmd(m);
    pingChildren();               // 예전 toChildren 자리 — 이 프레임이 받은 명령은 자식도 받을 수 있다
  }
  window.addEventListener('message', (e) => {
    if (reachable || e.source !== window.parent || !e.data || e.data.__rbcReach !== 1) return;
    reachable = true;
    const list = waiting;
    waiting = [];
    const now = Date.now();
    for (const w of list) if (now - w.at <= REACH_WAIT_MS) run(w.m);
  });

  // ==========================================================================
  // 전송 (#93) — window.postMessage 대신 background 중계. 11-session 이 frames:out 을 background 로 보내고,
  //   background 가 같은 탭의 프레임에 돌려준 것을 receive() 로 넘긴다(bg-core relay 주석).
  //   페이지 스크립트는 이 통로를 보지도 만들지도 못한다. 전에는 같은 모양의 postMessage 로 기록 정지 · primary 뽑기 ·
  //   검색어 · 청킹 크기를 바꿀 수 있었고, 명령에 실린 sessionId · 검색어가 광고 iframe 에도 보였다.
  // ==========================================================================
  //   명령: 최상위 → 같은 탭 모든 프레임(중첩 포함). 받는 범위는 아래 "연결 표시"로 예전 전달 사슬과 같게 맞춘다.
  //   하위 프레임이 없으면 보내지 않는다(대부분의 글: background 를 깨우지 않는다).
  //   크롬이 미리 준비 중인 문서(document.prerendering, #88)는 중계하지 않는다(양쪽 다) — 그 문서의 최상위는 frameId 가 0 이
  //   아닐 수 있어(예상) 거절되고, 그 문서 iframe 의 답이 지금 보이는 문서의 최상위로 갈 수 있다.
  //   그동안의 선출은 최상위 혼자다. 화면이 된 뒤 본문이 iframe 이면 최상위 대기가 유닛 0개 → 다시 뽑기(settle:empty)로 iframe 을 찾는다(예상).
  function toFrames(msg) {
    if (window.frames.length && !document.prerendering) bus.emit('frames:out', { to: 'all', msg });
  }

  //   답: iframe → 최상위.
  function toTop(msg) {
    if (document.prerendering || !reachable) return;
    bus.emit('frames:out', { to: 'top', msg: Object.assign({ tag: TAG }, msg) });
  }

  function remember(id) {
    if (seenMsg.size > 1000) seenMsg.clear();   // 장시간 세션에서 무한 증가 방지 — 넣기 전에 비운다(방금 보낸 id 를 잃지 않게)
    seenMsg.add(id);
  }

  function send(cmd, extra) {
    const msg = Object.assign({ cmd, id: Math.random().toString(36).slice(2) }, extra || {});
    remember(msg.id);          // 중계가 최상위에도 돌려주므로 먼저 기억한다 — 같은 명령을 두 번 실행하지 않게
    run(msg);                  // 자기 프레임에도 적용 + 자식에게 연결 표시
    toFrames(msg);
  }

  // ==========================================================================
  // 명령 해석 — primary 게이트만 걸고 버스로 넘긴다
  // ==========================================================================
  function handleCmd(m) {
    switch (m.cmd) {
      case 'scan':
        lastScanNo = m.no || 0;
        bus.emit('cmd:scan');                   // primary 아닌 프레임도 돈다 (선출 근거)
        break;
      case 'quiet':                             // #96 대기 중 조용히 — 모든 프레임
        applyQuiet(m.on);
        break;
      case 'primary': {
        isPrimary = (m.tag === TAG);
        primaryKnown = true;
        const held = heldStart;
        heldStart = null;
        bus.emit('primary:changed', { isPrimary });
        if (!isPrimary) bus.emit('cmd:overlay', { on: false });
        else if (held) bus.emit('cmd:start', held);   // 선출 전에 온 start (위 heldStart 주석)
        break;
      }

      // 전 프레임이 알아야 하는 것
      case 'focus':    bus.emit('cmd:focus', m); break;      // [C2]
      case 'query':    bus.emit('cmd:query', m); break;      // [C8]

      case 'chunk':
        if (RBC.recorder.isRecording()) break;               // BUG-1
        if (isPrimary) bus.emit('cmd:chunk', m);
        break;

      // primary 전용
      case 'start':
        if (isPrimary) bus.emit('cmd:start', m);
        else heldStart = primaryKnown ? null : m;   // 새 start 는 옛 보관분을 갈아 끼운다(세션 교체)
        break;
      // 사유를 실어 보낸다: user(세션 정지 방송) / navigation(SPA, 구간만 닫음)
      case 'stop':
        heldStart = null;                       // 보관한 start 도 버린다 (heldStart 주석)
        if (isPrimary) bus.emit('cmd:stop', m);
        break;
      case 'overlay': if (isPrimary) bus.emit('cmd:overlay', m); break;
      case 'list':    if (isPrimary) bus.emit('cmd:list'); break;
      case 'label':   if (isPrimary) bus.emit('cmd:label'); break;   // 12-label (팝업 "다 읽었어요")
      case 'evallist': if (isPrimary) bus.emit('cmd:evallist', m.list); break;   // 12-label 평가 글 목록 (여러 글 버전 #83)
    }
  }

  // background 중계로 받은 것 (11-session 이 부른다). window 의 message 로는 명령을 받지 않는다(연결 표시만, 위 주석).
  function receive(m) {
    if (!m || typeof m !== 'object') return;
    if (m.cmd) {
      if (!m.id || seenMsg.has(m.id)) return;   // 최상위가 보낸 자기 명령 · 같은 명령 두 번
      remember(m.id);
      if (reachable) { run(m); return; }
      const now = Date.now();
      waiting = waiting.filter((w) => now - w.at <= REACH_WAIT_MS).slice(-50);
      waiting.push({ m, at: now });
      return;
    }
    // 응답은 최상위만 처리한다.
    if (!IS_TOP) return;
    if (m.res === 'scan') collectScan(m);
    else if (m.res === 'stat') bus.emit('stat', m);
    else if (m.res === 'reelect') reelect();
    else if (m.res === 'list') bus.emit('units:list', m.list);
  }

  // ==========================================================================
  // 스캔 + primary 선출
  //   주의: onclick 에 doScan 을 직접 넣으면 이벤트 객체가 auto 인자로 들어가
  //         재시도 카운터가 리셋되지 않는다. 호출부는 doScan() 으로 부를 것.
  // ==========================================================================
  function doScan(auto) {
    if (!IS_TOP) return;                            // 선출은 최상위가 주관한다
    if (RBC.recorder.isRecording()) return;         // BUG-1/2: 기록 중 재스캔 금지
    if (auto && scanTries >= CFG.SCAN_RETRY_MAX) return;
    if (auto && quiet === true) return;             // #96 대기 중 조용히 — 저절로 도는 재시도 · 복구는 멈춘다
    if (!auto) { scanTries = 0; bootHeld = false; }  // 손 스캔 · 풀린 첫 스캔 = 미뤄 둔 것을 한 셈 (#96 검토)

    scanBucket = [];
    clearTimeout(scanTimer);
    if (!auto) { scanStarts.clear(); lateLog = []; }  // 새 스캔 주기
    scanAt = Date.now();
    scanOpen = true;                                // 최상위 자기 답은 send 안에서 바로 모인다 → 먼저 연다
    scanStarts.set(scanNo + 1, scanAt);
    if (scanStarts.size > 50) scanStarts.delete(scanStarts.keys().next().value);
    send('scan', { no: ++scanNo });

    scanTimer = setTimeout(() => {
      scanOpen = false;
      if (!scanBucket.length) {
        if (scanTries < CFG.SCAN_RETRY_MAX) {
          scanTries++;
          bus.emit('scan:progress', { tries: scanTries, max: CFG.SCAN_RETRY_MAX });
          setTimeout(() => doScan(true), CFG.SCAN_RETRY_MS);
        } else {
          bus.emit('scan:failed');
        }
        return;
      }
      scanTries = 0;
      scanBucket.sort((a, b) => b.units - a.units || b.chars - a.chars);
      const old = scanBucket[0];                      // 옛 규칙(유닛 최다) — 패널 비교용으로만 남긴다
      const win = pickNew(scanBucket);                // #47
      primaryTag = win.tag;

      send('primary', { tag: primaryTag });
      send('focus', { on: !document.hidden && document.hasFocus() });   // [C2] 초기 동기화
      const q = RBC.recorder.query();                                    // [C8]
      if (q) send('query', { q });

      bus.emit('scan:done', {
        frames: scanBucket.length,
        tag: win.tag,
        isSelf: win.tag === TAG,
        units: win.units,
        chars: win.chars,
        root: win.root || null,
        // 패널 뽑기 줄 (#47): 후보 전부 + 옛 규칙이었으면 고를 프레임
        cands: scanBucket.map(c => ({ tag: c.tag, units: c.units, chars: c.chars, ms: c.ms,
          how: (c.root && c.root.how) || null, top: c.tag === TAG, host: hostOf(c.href) })),
        limit: CFG.SCAN_COLLECT_MS,                   // 마감 (패널이 도착 ms 와 같이 보인다)
        no: scanNo,
        late: lateLog.slice(),                        // 이번 주기에 마감 뒤 온 답 (앞 시도 것 포함)
        old: old.tag,
      });
    }, CFG.SCAN_COLLECT_MS);
  }

  // 새 뽑기 규칙 (#47, 11-06 서현 승인) — 지금 규칙(유닛 최다)을 그대로 두고 세 조건이 다 맞을 때만 최상위를 고른다.
  //   ① 지금 규칙의 승자가 iframe ② 그 iframe 루트가 제대로 못 찾은 것(body · fallback · 루트 정보 없음)
  //   ③ 최상위 루트는 제대로 찾은 것(semantic · site).
  //   짧은 기사 + 광고 문구 많은 광고 iframe(경향 202609062013025: 최상위 4 유닛 vs ACROSS 광고 19 유닛,
  //   bizwatch 0827/0003: 최상위 3 유닛 semantic vs 데이블 위젯 4 유닛 fallback)에서 광고 · 위젯이 뽑혔다.
  //   블로그 PC 처럼 본문 iframe 이 루트를 제대로 찾는 경우 · iframe 없는 페이지 · 최상위가 이미 이기는 페이지는 결과가 같다.
  //   bucket 은 지금 규칙 순서로 정렬된 것. 최상위는 유닛이 있어야 bucket 에 있다(collectScan).
  const GOOD_ROOT = { site: true, semantic: true };
  function pickNew(bucket) {
    const win = bucket[0];
    if (win.tag === TAG) return win;
    const top = bucket.find(c => c.tag === TAG);
    const how = (c) => c.root && c.root.how;
    if (top && GOOD_ROOT[how(top)] && !GOOD_ROOT[how(win)]) return top;
    return win;
  }

  const hostOf = (href) => { try { return new URL(href).hostname; } catch (e) { return String(href || ''); } };

  // primary 다시 뽑기 — 대기 중인 primary 가 본문을 못 찾았을 때(settle:empty, 5-recorder).
  //   블로그 PC: 본문 iframe 이 최상위의 스캔 재시도보다 늦게 뜨면 선출이 실패하고 최상위가 기본 primary 로 남는다.
  //   재시도 횟수가 이미 다 찼어도 한 번은 스캔하도록 횟수를 하나 남겨 둔다(성공하면 0 으로 돌아감).
  //   이 스캔이 iframe 을 뽑으면 send('primary') → 대기 중이던 프레임은 primary:changed 로 대기를 취소하고,
  //   scan:done → 11-session 합류 → 새 primary 가 대기를 시작한다.
  function reelect() {
    if (!IS_TOP) return;
    scanTries = Math.min(scanTries, CFG.SCAN_RETRY_MAX - 1);
    doScan(true);
  }

  function collectScan(m) {
    if (!(m.units > 0)) return;
    const at = scanStarts.get(m.no);
    if (at == null) return;                           // 이번 주기 밖의 답
    const ms = Date.now() - at;
    if (m.no === scanNo && scanOpen) { scanBucket.push(Object.assign({}, m, { ms })); return; }
    // 마감 뒤 · 앞 시도의 답 (#93) — 뽑기에는 안 넣는다(앞 스캔의 늦은 답이 섞이지 않게). 화면에만.
    //   replaced = 마감 전에 왔는데 그새 새 스캔이 시작돼 안 쓴 답(늦은 게 아님). 마감을 넘긴 답만 진짜 늦음.
    const late = { no: m.no, tag: m.tag, units: m.units, chars: m.chars, ms, limit: CFG.SCAN_COLLECT_MS,
      replaced: ms < CFG.SCAN_COLLECT_MS,
      how: (m.root && m.root.how) || null, top: m.tag === TAG, host: hostOf(m.href) };
    lateLog.push(late);
    if (lateLog.length > 20) lateLog.shift();
    bus.emit('scan:late', late);
  }

  // ==========================================================================
  // export 저장
  //   최상위 프레임에서만 실제로 파일이 떨어진다.
  // ==========================================================================
  function download(payload) {
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });   // 한 줄 (팀 결정, 용량)
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    // bundle 은 session.sessionId, 옛 단일 payload 는 meta.sessionId
    const sid = ((payload.session && payload.session.sessionId) ||
      (payload.meta && payload.meta.sessionId) || 'nosid').slice(0, 8);
    // 참여 번호를 파일 이름 앞에 (2026-10-11): 한 노트북에서 여러 명을 받을 때 다운로드 폴더에서 사람별로 바로 갈리게.
    //   파일 이름에 못 쓰는 글자는 _ 로. 동의 전 로그라 tester 가 없으면 NOID. consent.js exportFile() 과 같은 규칙.
    const pno = String((payload.session && payload.session.tester && payload.session.tester.participantNo) || 'NOID')
      .replace(/[^A-Za-z0-9_-]/g, '_');
    a.download = `rbc_${pno}_${sid}_${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ==========================================================================
  // 구독 — 안에서 나가는 사실을 최상위로 중계
  // ==========================================================================

  // 2-units 가 스캔을 마치면 선출의 입력이 된다.
  bus.on('units:scanned', (d) => {
    // root: 이 프레임이 본문으로 고른 요소와 이유 (1-stream). 패널이 primary 것을 보여준다.
    const info = { tag: TAG, no: lastScanNo, units: d.count, href: location.href, chars: d.chars,
      root: RBC.stream.rootInfo() };
    if (IS_TOP) collectScan(info); else toTop(Object.assign({ res: 'scan' }, info));
  });

  bus.on('units:list', (list) => { if (!IS_TOP) toTop({ res: 'list', list }); });
  // iframe 의 stat 중계 줄이기 (#93): 중계는 background 를 거치므로(iframe → background → 최상위) 매번 보내지 않는다.
  //   팝업 · 11-session 이 보는 상태(기록 중 · 본문 준비 중 · 유닛 수 · primary 여부)가 바뀌면 바로 보내고,
  //   나머지(패널 숫자)만 바뀐 건 최신 값 하나를 들고 있다가 STAT_RELAY_MS 에 한 번 보낸다.
  //   상태가 바뀌어 바로 보낼 때 들고 있던 옛 값은 버린다 — 옛 숫자가 나중에 도착해 새 상태를 덮지 않게.
  //   정기 stat 은 4틱(약 600ms)마다라 패널 숫자는 iframe 본문 글에서 최대 1초 늦게 바뀐다. 최상위 본문 글은 중계가 없어 그대로.
  const STAT_RELAY_MS = 1000;
  let statKey = null, statAt = 0, statHeld = null, statTimer = null;
  const keyOf = (s) => [!!s.recording, !!s.settling, s.units, !!s.isPrimary].join('|');
  function statSend(s) {
    clearTimeout(statTimer);
    statTimer = null; statHeld = null;
    statKey = keyOf(s); statAt = Date.now();
    toTop(s);
  }
  bus.on('stat', (s) => {
    if (IS_TOP || !s) return;
    const wait = statAt + STAT_RELAY_MS - Date.now();
    if (keyOf(s) !== statKey || wait <= 0) { statSend(s); return; }
    statHeld = s;
    if (!statTimer) statTimer = setTimeout(() => { if (statHeld) statSend(statHeld); }, wait);
  });

  bus.on('export:ready', (payload) => { if (IS_TOP) download(payload); });

  // 최상위의 활동·포커스를 하위 프레임으로 브로드캐스트한다.
  bus.on('settle:empty', () => { if (IS_TOP) reelect(); else toTop({ res: 'reelect' }); });

  bus.on('focus:broadcast', (d) => send('focus', { on: d.on }));

  // ==========================================================================
  // 공개
  // ==========================================================================
  // #96 첫 스캔 (10-boot 부팅 · 11-session SPA 주소 바뀜). 조용하면 붙잡아 둔다
  function bootScan() {
    if (quiet === true) { bootHeld = true; return; }
    doScan();
  }
  // #96 조용히 켜고 끄기 (11-session, 최상위). 같은 탭 iframe 에도 'quiet' 명령으로 알린다 — 본문이 iframe 인
  //   블로그 PC 에서 정지 뒤 그 프레임의 7-observer 가 계속 다시 읽지 않게. 바뀔 때만 보낸다(방송마다 중계하지 않게).
  //   뒤에 새로 뜬 iframe 은 모름(null) 그대로지만, 스캔 명령을 받기 전엔 유닛이 없어 다시 읽을 것도 없다.
  function setQuiet(v) {
    if (quiet === !!v) return;
    send('quiet', { on: !!v });                   // 자기 프레임에도 적용(run → handleCmd)
  }
  // 풀릴 때 붙잡아 둔 첫 스캔을 돌린다 → scan:done → 11-session 합류 (doScan 은 최상위에서만 돈다)
  function applyQuiet(v) {
    quiet = !!v;
    if (!quiet && bootHeld) { bootHeld = false; doScan(); }
  }

  RBC.frames = {
    send,
    doScan,
    bootScan,                            // #96 10-boot 의 첫 스캔
    setQuiet,                            // #96 11-session 이 세션 상태로
    quiet: () => quiet,                  // #96 7-observer · 패널
    bootHeld: () => bootHeld,            // #96 패널
    receive,                             // 11-session 이 background 중계로 받은 것을 넘긴다 (#93)
    isPrimary: () => isPrimary,
    primaryTag: () => primaryTag,
  };
})();