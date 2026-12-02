/* =============================================================================
 * 0-core.js — 네임스페이스 · 이벤트 버스 · 설정 · 순수 유틸
 *
 * 소유: CFG, IS_TOP, TAG, bus, util
 * 의존(직접 호출): 없음 (최하위 레이어)
 * 발행: 없음   구독: 없음
 *
 * 이 파일에는 상태가 없다. DOM도 안 건드린다.
 * 다른 모든 파일이 여기에 의존하므로 manifest의 js 배열 맨 앞에 와야 한다.
 *
 * --- 규칙 ------------------------------------------------------------------
 *   직접 호출은 "명령"이고 큰 번호 → 작은 번호 방향으로만 한다.
 *   버스 이벤트는 "사실 통보"이고 방향 제약이 없다.
 *   버스는 프레임 안에서만 돈다. iframe 경계를 넘는 건 6-frames.js 의 background 중계(#93).
 * ========================================================================== */
(() => {
  'use strict';

  // 같은 프레임에 두 번 주입된 경우. 기존 인스턴스를 살려두고 2회차는 전부 빠진다.
  // (나머지 파일은 전부 맨 위에서 RBC.dup 을 확인한다)
  if (window.RBC) { window.RBC.dup = true; return; }

  // ==========================================================================
  // CONFIG
  //   청킹 값(TARGET_CHARS · MIN_CHARS · MAX_CHARS · MIN_UNIT_CHARS)은 기본값이다. 패널 슬라이더는
  //   2-units 의 chunkOpts(target · min · max)를 바꾸고 여기는 안 바뀐다.
  // ==========================================================================
  const CFG = {
    SCHEMA_VERSION: 4,        // [C9] v3 = 감사 §8, v4 = 표 유닛(유닛 kind 'table' · 조각 cell, #54). 3 미만은 check_session · extract_features 가 거부
    TICK_MS: 150,             // 마스터 클럭
    CENTER_RATIO: 0.49,       // GVAM 중앙선 (뷰포트 세로 비율)

    // --- 청킹 ---
    TARGET_CHARS: 200,
    MIN_CHARS: 110,
    MAX_CHARS: 340,
    MIN_UNIT_CHARS: 15,

    // --- 히트 테스트 ---
    CENTER_Y_TOL: 44,         // 중앙선이 여백에 걸렸을 때 허용할 세로 거리(px)
    EDGE_Y_TOL: 8,            // [C1] 뷰포트 가장자리 탐색은 엄격하게
    EDGE_STEPS: 8,            // [C1] 가장자리에서 안쪽으로 몇 번 찔러볼지
    CURSOR_TOL: 3,

    MIN_ROOT_TEXT: 200,
    STAT_EVERY: 4,

    // --- 스캔 / DOM 감시 ---
    FIRST_SCAN_DELAY: 600,
    SCAN_COLLECT_MS: 400,
    SCAN_RETRY_MAX: 5,
    SCAN_RETRY_MS: 1500,
    MUTATION_DEBOUNCE: 800,
    MUTATION_DEBOUNCE_REC: 700,     // 0-B: 5000 → 700. 늦게 그려진 본문(노션 토글)이 5~15초 유닛 없이 읽히던 것
    MUTATION_MAX_WAIT: 2500,        // 변경이 끊이지 않아도 이 시간 안에는 한 번 재스캔 (디바운스 굶주림 방지)
    RESCAN_MIN_GAP_REC: 1500,       // 0-B: 15000 → 1500. splice 는 바뀐 구간만 다시 자르므로 자주 해도 된다

    // --- 본문 준비 중 대기 (0-B 마지막, 2026-10-08) ---
    //   구간을 열기 전에 본문 글자가 SETTLE_QUIET_MS 동안 안 바뀔 때까지 기다린다(최대 SETTLE_MAX_MS).
    //   시계는 탭이 보일 때만 간다. 근거 · 값의 검증 방법은 5-recorder 헤더.
    SETTLE_POLL_MS: 300,
    SETTLE_QUIET_MS: 1500,
    SETTLE_MAX_MS: 6000,
    SETTLE_MAX_MS_NOTION: 15000,    // 노션 펼침(#37): 블록이 다 붙을 때까지. 그동안 가리개가 페이지를 막는다(서현 11-03)
    SETTLE_ASK_MS: 2000,            // 유닛 0개로 기다리는 동안 primary 다시 뽑기를 요청하는 간격 (블로그 PC 느린 iframe)
    SETTLE_EMPTY_POLL_MS: 1000,     // 최대 대기를 넘겨도 유닛 0개면 이 간격으로 계속 확인 (빈 페이지 비용 줄이기)

    // --- 세션 ---
    IDLE_TIMEOUT_MS: 10 * 60 * 1000,   // [C5] 크롬 안 10분 무동작 → 자동 종료. 판정은 background(bg-core IDLE_IN_MS 와 같아야 함), 여기 값은 meta 기록용
    ACTIVITY_PING_MS: 5000,            // [C5] 입력을 background 무동작 시계에 알리는 최소 간격 (프레임마다, #26)
    IDLE_POLL_MS: 3000,                // 패널이 켜져 있을 때 background 무동작 시계를 다시 받는 주기 (#26)

    // --- 세션 · 페이지 구간 (background 연동) ---
    FLUSH_MS: 1000,           // timeline 조각을 background 로 넘기는 주기. 데이터 해상도와 무관
    SKIP_TOAST_MS: 4500,      // "이 사이트는 기록할 수 없어요" 알림이 떠 있는 시간 (#49)
    URL_POLL_MS: 400,         // SPA 이동 감지 (pushState 는 격리 월드에서 못 잡는다)

    PANEL_ID: 'rbc-panel',
  };

  // ==========================================================================
  // 프레임 식별
  // ==========================================================================
  const IS_TOP = (() => { try { return window.top === window; } catch (e) { return false; } })();
  const TAG = Math.random().toString(36).slice(2, 7);

  // ==========================================================================
  // 이벤트 버스
  //   한 프레임 안에서만 동작한다. 구독자가 던진 예외는 삼키고 로그만 남긴다
  //   (한 구독자가 터져서 틱 전체가 멈추면 안 되므로).
  //   디버깅: 콘솔에서 RBC.bus.debug = true
  // ==========================================================================
  const bus = (() => {
    const map = new Map();
    const api = {
      debug: false,
      on(ev, fn) {
        if (!map.has(ev)) map.set(ev, []);
        map.get(ev).push(fn);
      },
      emit(ev, data) {
        if (api.debug) console.log('[RBC bus]', TAG, ev, data);
        const list = map.get(ev);
        if (!list) return;
        for (const fn of list) {
          try { fn(data); } catch (e) { console.error('[RBC]', ev, e); }
        }
      },
      // 분할 중에 "이 이벤트를 아무도 안 듣고 있나?" 확인용
      listeners(ev) { return (map.get(ev) || []).length; },
    };
    return api;
  })();

  // ==========================================================================
  // 순수 유틸 — 상태를 안 읽고 안 쓴다
  // ==========================================================================

  // 원본 content.js 의 이 두 정규식에는 눈에 보이지 않는 U+200B(제로폭 공백)가
  // 문자 클래스 안에 직접 들어 있었다. 동작은 같지만 편집기에서 실수로 지우면
  // 조용히 깨지므로 \u200B 이스케이프로 바꿨다. 동작은 완전히 동일하다.
  const WS = /[\s\u200B]/;
  const WS_RUN = /[\s\u200B]+/g;

  function isWs(ch) { return ch !== undefined && WS.test(ch); }
  function clean(s) { return s.replace(WS_RUN, ' ').trim(); }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function hash(str) {                       // FNV-1a → base36
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h.toString(36);
  }

  function uuid() {
    try { if (crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) { /* noop */ }
    return 'sid-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  // [C8] referrer가 검색 결과 페이지면 쿼리를 뽑는다.
  //      단, Referrer-Policy 때문에 origin만 오는 사이트가 많다 → 실패 시 패널 입력으로 보완.
  const SEARCH_HOSTS = /(^|\.)(google|bing|duckduckgo|daum|naver|yahoo|search\.brave)\./i;
  const SEARCH_KEYS = ['q', 'query', 'p', 'wd', 'text', 'keyword'];

  function searchQueryFromReferrer() {
    try {
      if (!document.referrer) return null;
      const u = new URL(document.referrer);
      if (!SEARCH_HOSTS.test(u.hostname)) return null;
      for (const k of SEARCH_KEYS) {
        const v = u.searchParams.get(k);
        if (v && v.trim()) return v.trim();
      }
    } catch (e) { /* noop */ }
    return null;
  }

  // ==========================================================================
  // 페이지 식별
  //   "같은 글인가"의 기준. SPA 이동 감지(11-session)와 페이지 구간의
  //   pageId(5-recorder → background) 가 같은 함수를 써야 둘이 어긋나지 않는다.
  //
  //   - 해시는 뺀다: 목차·댓글 앵커 이동은 다른 글이 아니다.
  //   - 추적 파라미터는 뺀다: 읽는 중에 붙어도 다른 글이 아니다.
  //     여기 없는 파라미터 때문에 같은 글이 둘로 갈리면 이 목록에 추가한다.
  //   - 나머지 파라미터는 정렬한다: 순서만 바뀐 URL 은 같은 글이다.
  //   - iframe 이 primary 인 사이트(네이버 블로그)는 iframe 자기 URL 이 기준이다.
  //     본문이 사는 문서의 주소이고, 글마다 다르다.
  // ==========================================================================
  const TRACKING_PARAM = /^(utm_|fbclid$|gclid$|igshid$|spm$|_ga$|ref_src$)/i;

  function pageKey(href) {
    let u;
    try { u = new URL(href); } catch (e) { return String(href || ''); }
    const keep = [];
    u.searchParams.forEach((v, k) => {
      if (!TRACKING_PARAM.test(k)) keep.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    });
    keep.sort();
    return u.pathname + (keep.length ? '?' + keep.join('&') : '');
  }

  function pageId(href) {
    try { return new URL(href).origin + pageKey(href); } catch (e) { return String(href || ''); }
  }

  // ==========================================================================
  // 기록 안 할 주소 (#49) — 규칙 목록은 background 가 준다(11-session 이 hello · 방송으로 받음)
  //   규칙 url = BE · 웹의 수집 제외 표시형 "도메인[:포트][경로][?쿼리]"(프로토콜 · 맨 앞 www. 없음, 끝 슬래시 없음).
  //   걸리는 주소(확장이 정한 기본값 — 웹 · BE 에는 맞춤 규칙이 없다, 11-06):
  //     도메인 = 같거나 그 하위 도메인(zdnet.co.kr → m.zdnet.co.kr 도) · 포트 = 같음(없으면 기본 포트만)
  //     경로 = 없으면 전부, 있으면 그 경로 또는 그 아래(/feed → /feed · /feed/1, /feeds 는 아님)
  //     쿼리 = 규칙에 있는 이름=값이 주소에 다 있음
  //   exact = 엔진 목록(bg-core NO_RECORD_SITES)에만 쓰는 표시(#80): 도메인이 똑같고(하위 도메인 X) 경로도 똑같을 때만
  //     (경로 없음 = 첫 화면 "/" 만). 포털 첫 화면처럼 "그 주소 하나"만 빼려고 — 보통 규칙은 그 아래 전부라 naver.com 이
  //     뉴스 · 블로그까지 다 막는다. BE · 웹 표시형에는 없는 표시라 서버 규칙에는 안 붙는다.
  //   path = 엔진 목록에만 쓰는 표시(#80): 경로 모양(정규식 글자). 앞부분이 같은 글 · 목록 주소를 가른다
  //     (네이버 카페 /f-e/cafes/<번호>/menus/… = 게시판 목록, …/articles/… = 글). 메시지로 오가므로 RegExp 가 아니라 글자.
  //   home = 엔진 목록에만 쓰는 표시(#80, 11-26 서현 "첫 화면이면 다 기록에서 제외 · 완전 보수적으로 본문만"): url 과 상관없이
  //     모든 사이트의 첫 화면 — 경로가 / 뿐 · ? 쿼리 없음 · #/ · #! 화면 이동 표시 없음(#top 같은 칸 이동은 첫 화면 그대로).
  //     /?p=123(워드프레스 기본 글 주소) · #/post/1(앱처럼 화면 바꾸는 사이트)은 글일 수 있어 안 건다.
  //     except = 첫 화면이 곧 글일 수 있는 도메인(정규식 글자) — 안 건다.
  //   exactHost = 엔진 목록에만(#86): 도메인이 똑같을 때만(하위 도메인 X — 같은 신문사라도 biz. · sports. 는 주소 모양이 다름).
  //   article = 엔진 목록에만(#86): 그 사이트의 "기사 주소 모양"(정규식 글자, 경로 + ?쿼리 에 맞춰 봄 — 기사 번호가 쿼리에 있는
  //     사이트가 있음). 주소가 이 모양이 **아니면** 걸린다 = 메뉴로 들어가는 기사 목록 화면(아래 칸 · 2쪽 · 바뀐 메뉴까지).
  //     맞춰 보는 경로는 끝 슬래시 그대로 · 대소문자 무시. 모양 글자가 틀려 RegExp 가 안 되면 안 건다(막지 않는 쪽).
  //   seg = 엔진 목록에만(#86): url 과 상관없이 모든 사이트 — 주소 경로의 한 칸이 이 모양(정규식 글자, 대소문자 무시)이면 걸림.
  //     로그인 · 회원가입 화면(/member/login.php · /users/sign_in · /join). 칸 **전체**가 맞아야 해서 /join-the-team 같은 글 주소는 안 걸림.
  //     except = 안 거는 도메인(정규식 글자, home 과 같음) · exceptPath = 안 거는 경로 모양(정규식 글자, 대소문자 무시) — 위키 /wiki/Login · 문서 /docs/…/sign-in · 태그 /tag/login 같은 글 주소.
  //   unlessSel = 엔진 목록에만(#90, 11-30 서현 "화면 내용으로 가르기"): 지금 문서에 이 칸(CSS 선택자)이 하나라도 있으면 안 건다.
  //     같은 주소가 블로그 설정 · 스킨에 따라 글 목록이기도 본문 통째이기도 한 화면(티스토리 카테고리 · 첫 화면) — 본문 칸이 없을 때만 목록.
  //     문서를 보는 건 이 조건뿐이라 탭(최상위 문서)에서 부를 때만 뜻이 있다. 선택자가 틀려 querySelector 가 던지면 안 건다(막지 않는 쪽).
  //   돌려주는 것 = 처음 걸린 규칙 { url, why } | null
  // ==========================================================================
  function dec(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }
  function skipMatch(href, rules) {
    if (!rules || !rules.length) return null;
    let u;
    try { u = new URL(href); } catch (e) { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase().replace(/^www\.(?=[^.]+\.)/, '');
    const path = dec(u.pathname.replace(/\/+$/, ''));           // BE 표시형 경로는 입력 그대로(한글이 안 풀렸을 수 있음) → 둘 다 풀어서 비교
    for (const r of rules) {
      if (r && r.seg) {
        let re; try { re = new RegExp(r.seg, 'i'); } catch (e) { continue; }
        if (r.except) { let ex; try { ex = new RegExp(r.except); } catch (e) { ex = null; } if (ex && ex.test(host)) continue; }
        if (r.exceptPath) { let ep; try { ep = new RegExp(r.exceptPath, 'i'); } catch (e) { ep = null; } if (ep && ep.test(dec(u.pathname))) continue; }
        if (u.pathname.split('/').some((x) => x && re.test(dec(x)))) return r;
        continue;
      }
      if (r && r.home) {
        if (path || u.search || /^#[!/]/.test(u.hash)) continue;
        if (r.except) { let re; try { re = new RegExp(r.except); } catch (e) { re = null; } if (re && re.test(host)) continue; }
        return r;
      }
      const m = /^([^/?:]+)(?::(\d+))?(\/[^?]*)?(?:\?(.*))?$/.exec(String((r && r.url) || ''));
      if (!m) continue;
      const [, rHost, rPort = '', rRaw = '', rQuery = ''] = m;
      const rPath = dec(rRaw);
      const h = rHost.toLowerCase();
      if (r.exact) {
        if (host !== h || path !== rPath.replace(/\/+$/, '')) continue;
      } else if (r.exactHost) {
        if (host !== h) continue;
      } else if (host !== h && !host.endsWith('.' + h)) continue;
      if (u.port !== rPort) continue;
      if (rPath && path !== rPath && !path.startsWith(rPath + '/')) continue;
      if (r.path) { let re; try { re = new RegExp(r.path); } catch (e) { continue; } if (!re.test(path)) continue; }
      if (r.article) {                                         // 끝 슬래시를 지우지 않은 경로(/view/?id= 꼴) · 대소문자 무시(newsid= 등)
        let re; try { re = new RegExp(r.article, 'i'); } catch (e) { continue; }
        if (re.test(dec(u.pathname) + u.search)) continue;
      }
      if (rQuery) {
        let all = true;
        new URLSearchParams(rQuery).forEach((v, k) => { if (!u.searchParams.getAll(k).includes(v)) all = false; });
        if (!all) continue;
      }
      if (r.unlessSel) {
        let found = true;
        try { found = typeof document !== 'undefined' && !!document.querySelector(r.unlessSel); } catch (e) { found = true; }
        if (found) continue;
      }
      return r;
    }
    return null;
  }

  // ==========================================================================
  // 공개
  // ==========================================================================
  window.RBC = {
    dup: false,
    CFG,
    IS_TOP,
    TAG,
    bus,
    util: { isWs, clean, esc, hash, uuid, searchQueryFromReferrer, pageKey, pageId, skipMatch },
  };
})();