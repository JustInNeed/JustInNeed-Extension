/* =============================================================================
 * bg-core.js — 세션 소유자 · 기록 로그 · sink (service worker 의 엔진 부분)
 *
 * 소유: 세션(sessionId, epoch, recording, 검색어), 탭 → 페이지 대응표,
 *       기록 로그(rec:*)
 * 저장: chrome.storage.local
 *
 * --- 엔진과 버전 파일 (#19) ----------------------------------------------------
 *   service worker 는 버전 폴더의 background.js 하나다. 그 파일이 importScripts 로
 *   이 엔진(bg-core.js)과 버전 파일(data-collect/bg-collect.js 등)을 차례로 올린다.
 *   classic script 라 최상위 이름(S · put · handlers ...)을 서로 같이 본다.
 *   버전마다 다른 것은 VERSION 자리(mode · 시작 허락 · tester · 정지 뒤 · status 덧붙임)와
 *   handlers 에 더하는 명령뿐이다. 엔진은 버전 파일을 모른다 — VERSION 만 부른다.
 *
 * --- 왜 세션이 여기로 왔나 --------------------------------------------------
 *   content script 는 페이지마다 새로 뜨고 페이지와 함께 죽는다. 세션을 거기
 *   두면 탭을 옮기거나 다른 글로 가는 순간 세션이 사라진다.
 *   세션은 여기 하나만 두고, 각 탭은 "지금 이 글" 구간만 기록해서 넘긴다.
 *
 * --- 기록 로그: 테스트 버전과 실사용 버전이 같은 데이터를 갖는 이유 ----------
 *   들어온 것은 전부 record 하나로 만들어 로그에 순서대로 쌓는다(put).
 *   가공하지 않는다. 모드가 달라도 put 까지는 완전히 같다.
 *   예외 하나(#91): page 기록의 paragraphs 는 그 글에서 직전 page 기록 이후 바뀐 문단만, meta 는 구간 첫 기록에만 쓴다(pageDelta 주석).
 *   assemble() 이 pid 마다 마지막 값을 쓰므로 합친 결과는 전체를 쓸 때와 같다. 로그 한 줄 = 문단 전체가 아니다.
 *
 *     content script ──page/flush──▶ put() ──▶ rec:00000001, rec:00000002, ...
 *                                              │
 *                          download 모드: 쌓아뒀다가 export 때 assemble()
 *                          server   모드: 버전 파일(service/bg-sink.js)이 30초마다 잘라 보낼 상자에 넣는다(#34)
 *
 *   record 형식이 곧 서버 업로드 형식이다. assemble() 은 로그 → bundle 로 바꾸는
 *   순수 함수라서, 서버도 같은 로직으로 같은 bundle 을 만든다.
 *   "두 모드의 결과가 같은가" = "같은 로그를 넣으면 같은 bundle 이 나오는가".
 *
 * --- 글(pageId)과 구간(segId) ------------------------------------------------
 *   로그에는 구간 단위로 쌓는다. 구간 = "이 탭에서 이 글을 연 이번 한 번"
 *   (5-recorder 가 start() 마다 segId 를 만든다). 이게 원본이다.
 *   export 때 같은 글(pageId = origin + pageKey)의 구간들을 한 페이지로 합친다.
 *   이게 결정된 뷰다. 합쳐도 이벤트마다 segId·tabId 가 남으므로, 오프라인에서
 *   구간 단위로 다시 쪼갤 수 있고 연속 틱 간 차분을 경계에서 리셋할 수 있다.
 *   떠남/돌아옴(탭·창 전환)은 visit record 로 남는다. 첫 틱 전의 탭을 활성화하면
 *   visit 에는 tabId 만 남고 pageId 는 null 이다(탭 대응표는 page 기록이 채운다).
 *
 * --- 안 본 탭 ---------------------------------------------------------------
 *   5-recorder 는 첫 틱(보이고 + 창 포커스) 전에는 page 도 flush 도 보내지 않는다.
 *   그래서 세션 중 한 번도 안 본 탭은 이 로그에 URL·원문이 들어오지 않는다.
 *   export 의 droppedPages 는 그 규칙이 깨진 이상 사례를 보여주는 안전망이다.
 *   틱은 보이는 탭에서만 돈다(5-recorder 의 hidden/focused 게이트). 여기선 안 막는다.
 *
 * --- export 모양 -------------------------------------------------------------
 *   { kind: 'rbc-session', bundleVersion: 1, session: {...}, pages: [ v2 payload ... ] }
 *   pages 의 각 원소는 기존 v2 payload 그대로다. extract_features.py 는 피처
 *   계산을 안 바꾸고, 읽을 때 pages 를 풀기만 하면 된다.
 *
 * --- 무동작 시계 (#26) -------------------------------------------------------
 *   세션을 끝내는 규칙이라 세션 주인인 여기가 시계를 갖는다. 탭은 숨거나 크롬 밖에 있으면
 *   틱이 멈춰서 그 시간을 셀 수 없다.
 *     크롬 안 : 마지막 움직임에서 IDLE_IN_MS 를 넘기면 자동 정지
 *     크롬 밖 : 창 포커스가 없어진 때부터 IDLE_OUT_MS 를 넘기면 자동 정지. 그 안에 돌아오면 이어짐
 *   움직임 = 탭의 입력(activity 명령, 기록 안 하는 탭 · iframe 포함) · 탭 전환 · 크롬으로 돌아옴.
 *   확장이 못 들어가는 탭(새 탭 · 크롬 설정 · 웹스토어)에 가만히 있는 것 · 손대지 않고 영상만 보는 것은 움직임이 아니다
 *   — 자리를 비운 시간(화장실 등)을 걸러내려고 (10-31 서현).
 *   service worker 는 쉬면 꺼지므로 시각은 S 에 저장하고, 알람으로 30초마다 깨어 본다.
 *   움직임이 오면 시계를 고치기 전에 먼저 넘겼는지 본다 — 알람 사이에 돌아와도 넘긴 시간은 잡힌다.
 *
 * --- 기록 안 할 주소 (#49) ----------------------------------------------------
 *   규칙 목록은 여기 하나다: 엔진의 NO_RECORD_SITES(기록할 수 없는 사이트, 서현이 직접 넣음) + 버전 파일의
 *   VERSION.skipRules()(실사용 = 수집 제외 URL). sessionMsg 에 실어 탭에 준다. 주소를 맞춰 보는 건 탭(0-core skipMatch)
 *   — hello 에 탭 주소를 싣지 않으려고(아래 hello 주석). 걸린 탭은 기록 구간을 안 열고(규칙이 늦게 와 이미 열렸으면
 *   segend.reason 'excluded' 로 닫고) skip 으로 알려 온다 →
 *   여기서 그 탭의 툴바 아이콘을 회색(icons/*-off.png)으로 바꾸고 설명을 단다. 알림은 탭이 알아서 띄운다.
 *   정지하면 전부 되돌린다. 기록 데이터에는 아무것도 안 남는다.
 *
 * --- service worker 라서 지키는 것 --------------------------------------------
 *   1) 유휴 30초면 종료된다. 메모리 상태는 캐시, 원본은 storage.
 *   2) 리스너는 최상위에서 동기적으로 등록해야 깨어날 때 이벤트를 받는다.
 *   3) 동시에 온 메시지가 읽기-수정-쓰기를 꼬지 않도록 전부 serial() 로 줄 세운다.
 *      예외 하나: 프레임 중계(relay, #93)는 저장소를 안 건드리므로 줄 밖에서 바로 옮긴다(relay 주석).
 * ========================================================================== */
'use strict';

const TICK_MS = 150;          // 0-core CFG.TICK_MS 와 같아야 한다
const K_SESS = 'sess:cur';    // 세션 상태 (작은 것만)
const REC = 'rec:';           // 기록 로그. 키 = 'rec:' + seq 8자리
const IDLE_IN_MS = 10 * 60 * 1000;    // 크롬 안 무동작 → 자동 정지. 0-core CFG.IDLE_TIMEOUT_MS 와 같아야 한다
const IDLE_OUT_MS = 30 * 60 * 1000;   // 크롬 밖(창 포커스 없음) → 자동 정지
const IDLE_ALARM = 'rbc-idle';        // 무동작 검사 알람 (30초마다, 기록 중에만)
const IDLE_TEST = { in: 20 * 1000, out: 40 * 1000 };   // 패널 "빠른 시험" 때의 값. 기록을 시작할 때마다 꺼진다

// 기록할 수 없는 사이트 (#49). url = 0-core skipMatch 규칙(도메인[:포트][경로][?쿼리]), why = 탭 알림 · 패널의 이유 코드.
//   infinite = 무한 스크롤: 읽다 스크롤하면 다음 글을 끝없이 붙이고 주소를 바꾼다. 앞 글이 DOM 에 남아 같은 글이
//   여러 pageId 에 겹친다(예상). 자동 감지는 안 함 — 멀쩡한 사이트를 막을까 봐 목록으로만(11-06 서현).
//   search = 검색 결과 화면(#80): 본문이 없는 링크 목록이라 기록하지 않는다(11-13 서현 — 구글 · 네이버 · 다음 · 네이버 쇼핑).
//     검색어는 이 화면 기록에서 얻지 않는다: 글의 meta.searchQuery 는 referrer · 팝업 입력으로만 채워 왔고(구글은 referrer 에
//     검색어를 안 남김, 예상) AI 는 그 칸만 읽는다. 검색 결과 주소를 파싱하는 건 tools/extract_features 뿐(옛 기록용).
//     규칙 = 하위 도메인까지(m.search.naver.com 등) · 구글은 /search 경로만(google.com 통째는 지도 · 문서까지 걸림).
//     네이버 블로그 · 카페 홈의 검색(section.*.naver.com 의 검색 경로)도 검색 결과 목록(11-26 서현).
//   home = 포털 첫 화면(#80, 11-26 서현 — 구글 · 네이버 · 다음 · 네이버 쇼핑): 본문 없는 링크 모음. exact = 그 주소 하나만
//     (0-core skipMatch) — naver.com 아래 뉴스 · 블로그 글, 쇼핑 상품은 그대로 기록. 주소 모양은 서현 실측 전 = 예상.
const NO_RECORD_SITES = [
  { url: 'zdnet.co.kr', why: 'infinite' },      // 11-06 서현: 6번 스크롤 = 기사 7개 · 주소 · 제목 바뀜
  // 로그인 · 회원가입 화면(#86, 11-27 서현 "개인정보가 들어가는 페이지라 빼는 시도라도"): 입력칸 값(아이디 · 비밀번호)은 원래 기록에
  //   안 들어가지만, 이름 · 이메일 · 약관 같은 글이 보이는 화면이라 통째로 뺀다. 목록 맨 앞 — 다른 이유(list 등)보다 먼저 보이게.
  //   ① 모든 사이트: 주소 한 칸이 정확히 이 단어(+ .php 등 확장자)면. ② 로그인 전용 도메인. 화면의 비밀번호 칸 감지는 안 함(서현).
  { url: '(모든 사이트 로그인 · 가입 주소)', why: 'login',
    seg: '^(log-?in|sign-?in|sign_in|sign-?up|sign_up|join|register|log-?out|sign-?out)(\\.(php|html?|aspx?|jsp|do|naver|nhn))?$',
    // 예외(11-27 서현 "예외 도메인으로"): 위키 · 코드 저장소 · 패키지 · 개발 문서는 Login · Register · sign-in 이 글 제목인 주소가 흔함
    //   (검토가 확인: /wiki/Login · github.com/<사람>/register · npmjs.com/package/register). 그 사이트의 진짜 로그인 화면은 기록됨 —
    //   입력칸 값은 원래 기록 안 됨. 경로에 /docs/ · /tag/ · /tags/ · /category/ 가 있으면(개발 문서 · 태그 목록)도 안 건다.
    //   블로그 · 글 모음 사이트(11-30 서현 "velog · 네이버 블로그 같은 문서 사이트 더 제외"): 글 주소 한 칸이 글쓴이가 정한 말이라
    //   velog.io/@누구/join · 블로그.tistory.com/entry/login · …blogspot.com/…/join.html 같은 글이 막혔음. 이 사이트들의 진짜 로그인
    //   화면은 아래 사이트별 login 줄로 따로 막는다(네이버 블로그 · 블로그스팟은 nid.naver.com · accounts.google.com 에서 로그인).
    except: '(^|\\.)(wikipedia\\.org|wikimedia\\.org|namu\\.wiki|github\\.com|gitlab\\.com|npmjs\\.com|pypi\\.org|developer\\.mozilla\\.org|stackoverflow\\.com' +
      '|velog\\.io|blog\\.naver\\.com|tistory\\.com|brunch\\.co\\.kr|medium\\.com|notion\\.site|oopy\\.io|github\\.io|blogspot\\.com|wordpress\\.com|dev\\.to)$|^docs\\.',
    exceptPath: '/(docs?|documentation|tags?|category|categories)(/|$)' },
  { url: 'nid.naver.com', why: 'login' },            // 네이버 로그인 · 가입 · 내 정보
  { url: 'accounts.google.com', why: 'login' },
  { url: 'accounts.kakao.com', why: 'login' },
  { url: 'logins.daum.net', why: 'login' },
  { url: 'appleid.apple.com', why: 'login' },
  { url: 'idmsa.apple.com', why: 'login' },
  { url: 'login.microsoftonline.com', why: 'login' },
  { url: 'login.live.com', why: 'login' },
  { url: 'account.live.com', why: 'login' },
  { url: 'auth.wikimedia.org', why: 'login' },       // 위키백과 통합 로그인(11-27 서현 실측 — 위키미디어가 위 예외라 빠졌음)
  // 위 예외에 넣은 블로그 사이트의 진짜 로그인 · 가입 화면(11-30, 주소 모양 = 예상 · 서현 실측 전). 글 주소(/@누구/… · 블로그 하위 도메인)는 안 걸림.
  { url: 'velog.io', why: 'login', exactHost: true, path: '^/(signup|register|login|settings?)$' },   // /setting = 내 정보(이메일 · 이름, 11-30 서현 실측)
  { url: 'tistory.com', why: 'login', exactHost: true, path: '^/(auth|member)(/|$)' },     // www.tistory.com/auth/login
  { url: 'wordpress.com', why: 'login', exactHost: true, path: '^/(log-in|start)(/|$)' },
  { url: 'medium.com', why: 'login', exactHost: true, path: '^/m/(signin|callback)(/|$)' },
  { url: 'dev.to', why: 'login', exactHost: true, path: '^/(enter|users/sign_in)(/|$)' },
  { url: 'brunch.co.kr', why: 'login', exactHost: true, path: '^/(signin|signup)(/|$)' },
  // 위키백과 · 위키미디어 안의 로그인 · 계정 만들기 특수 문서(문서 '로그인'은 기록)
  { url: 'wikipedia.org', why: 'login', path: '^/wiki/(특수|Special):(로그인|UserLogin|계정만들기|CreateAccount)(/|$)' },
  { url: 'wikimedia.org', why: 'login', path: '^/wiki/(특수|Special):(로그인|UserLogin|계정만들기|CreateAccount)(/|$)' },
  // 위 예외 사이트의 진짜 로그인 · 가입 화면만 주소로 콕 집어(11-27 서현 "github.com/login 도") — 그 아래 주소까지.
  { url: 'github.com/login', why: 'login' },          // github 은 login · signup · logout 을 사람 이름으로 못 씀(예약)
  { url: 'github.com/signup', why: 'login' },
  { url: 'github.com/logout', why: 'login' },
  { url: 'github.com/session', why: 'login' },
  { url: 'gitlab.com/users/sign_in', why: 'login' },
  { url: 'gitlab.com/users/sign_up', why: 'login' },
  { url: 'npmjs.com/login', why: 'login' },
  { url: 'npmjs.com/signup', why: 'login' },
  { url: 'pypi.org/account', why: 'login' },          // /account/login · /account/register · 비밀번호 찾기
  { url: 'stackoverflow.com/users/login', why: 'login' },
  { url: 'stackoverflow.com/users/signup', why: 'login' },
  { url: 'accounts.firefox.com', why: 'login' },      // MDN 로그인이 넘어가는 모질라 계정(11-27 서현 실측 — 주소 경로가 /oauth 라 단어로 안 걸림)
  { url: 'developer.mozilla.org/users', why: 'login' }, // MDN 계정 주소(/users/fxa/login 등) — MDN 이 위 예외라 따로
  { url: 'namu.wiki/member', why: 'login' },          // 나무위키 문서는 /w/ — /member/ 는 로그인 · 가입 · 내 정보
  // 디스코드(11-27 서현 "문서 화면 말고는 막기"): 대화 화면(/channels · /app)은 chat, 그 밖의 discord.com 은 문서 모양이 아니면 list
  //   (/servers 서버 찾기 · 서버 소개 · 제품 소개 · 블로그 목록 /blog · /category/…). 문서 = 블로그 글 /blog/<글> · 안전 센터 글
  //   /safety/<번호-글> · 개발 문서 /developers/docs/… · 약관 /terms · /privacy · /guidelines(11-27 앱 브라우저로 링크 모양 확인).
  //   로그인 · 가입은 위 login 줄이 먼저. 첫 화면(/)은 이 list 줄에 걸린다(막히는 건 같고 이름표만 "글 목록 화면", 검토 11-30).
  { url: 'discord.com/channels', why: 'chat' },
  { url: 'discord.com/app', why: 'chat' },
  { url: 'discord.com', why: 'list', exactHost: true, article: '^/(blog|safety)/[^/?]+|^/developers/docs/.+|^/(terms|privacy|guidelines)/?(\\?|$)' },
  { url: 'support.discord.com', why: 'list', exactHost: true, article: '^/hc/([^/]+/)?articles/\\d+' },   // 고객센터 글(주소 모양 예상 — 앱 브라우저가 못 엶)
  // Claude(claude.ai, 11-27 서현 "아무 채팅 안 썼으면 기록 안 하게 — 본문이 아니니까"): 새 채팅 화면이 / 가 아니라 /new 라
  //   첫 화면 규칙(home)에 안 걸렸다 → /new 를 home 으로. 그 밖은 대화 · 공유 대화 · 아티팩트 주소 모양이 아니면 list
  //   (대화 목록 /recents · 프로젝트 /projects · /project/<id> · 설정 등 — 정부24 · 디스코드와 같은 "문서만" 원칙).
  //   주소 모양은 예상(앱 브라우저는 로그인 안 됨): 대화 /chat/<uuid> · 공유 /share/<uuid> · 아티팩트 /artifact/… · /public/artifacts/….
  //   로그인 화면(/login)은 위 login 줄이 먼저.
  //   Claude Code 대화 /code/session_<id> 도 기록(11-29 서현 "목록 화면으로 간주하고 빼더라" — 저장본 주소로 확인). /code 자체는 목록.
  { url: 'claude.ai', why: 'home', exact: true },
  { url: 'claude.ai/new', why: 'home', exact: true },
  { url: 'claude.ai', why: 'list', exactHost: true, article: '^/(chat|share|artifact)/[^/?]+|^/public/artifacts/[^/?]+|^/code/session_[^/?]+' },
  // Gemini(gemini.google.com, 11-30 서현 "첫 채팅이어도 첫 화면으로 안 잡힘"): 새 채팅 화면이 /app(계정 바꾸면 /u/<n>/app)이라
  //   첫 화면 규칙에 안 걸렸다 → home. 기록 = 대화 /app/<id> · 노트북 /notebook/<id>(11-30 서현 "채팅이랑 다를 거 없는데 분류만 따로
  //   — 클로드 프로젝트 폴더처럼" → 기록) · 공유 /share/<id> · 젬 대화 /gem/<젬>/<id>. 나머지(설정 · 젬 목록 · 라이브러리 등) list.
  //   /app 은 서현 저장본 주소, /notebook/<id> 는 서현이 준 주소. /u/<n> · /share · /gem 모양은 예상(앱 브라우저는 로그인 안 됨).
  { url: 'gemini.google.com', why: 'home', exactHost: true, path: '^(/u/\\d+)?(/app)?$' },
  { url: 'gemini.google.com', why: 'list', exactHost: true, article: '^(/u/\\d+)?/(app|notebook|share)/[^/?]+|^(/u/\\d+)?/gem/[^/?]+/[^/?]+' },
  // 홍익대(hongik.ac.kr, 11-30 서현 "공지사항 게시판 목록은 빼고 본문만 · 첫 화면도 제외"): 학교 · 학과 사이트가 같은 게시판
  //   (글 = …do?mode=view&articleNo=<번호>, 목록 = mode=list, 앱 브라우저로 학과 공지 · 학교 뉴스 링크 확인). 첫 화면 = / · /kr · /kr/index.do ·
  //   학과 /wwwce · /wwwce/index.do. 그 밖(학과 소개 0101.do 같은 메뉴 화면 · 목록)은 list. 하위 도메인 전부(학과 www<과> · 클래스넷 cn 등
  //   다른 시스템도 글 모양이 아니면 막힘 — 클래스넷은 서현이 서버 제외 목록에도 넣을 것).
  { url: 'hongik.ac.kr', why: 'home', path: '^$|^(/[a-z0-9]+)?/index\\.do$|^/(kr|en)$|^/www[a-z0-9]+$' },
  { url: 'hongik.ac.kr', why: 'list', article: '[?&]mode=view(&|$)' },
  // 뤼튼 · Perplexity(#86, 11-30 서현 "ChatGPT · Claude 와 같은 방식으로"): 대화 화면만 기록, 나머지 list.
  //   뤼튼 대화 = /c/<id>(서현 저장본). Perplexity 대화 = /session/<id>(서현 저장본) · /search/<글> · 공개 글 /page/<글>(예상).
  //   첫 화면(/)은 모든 사이트 home 규칙.
  { url: 'wrtn.ai', why: 'list', exactHost: true, path: '.', article: '^/c/[^/?]+' },
  { url: 'perplexity.ai', why: 'list', exactHost: true, path: '.', article: '^/(session|search|page)/[^/?]+' },
  // 정부24(11-27 서현 "목록은 빼고 본문만 · 메뉴가 많아 규칙이 일일이 다르면 불편"): 상세 화면 주소 모양 하나로 가른다
  //   (앱 브라우저 확인). 하위 도메인 X — *.gov.kr 다른 기관 사이트는 안 건다.
  //   plus.gov.kr(새 정부24): 상세 = 경로 마지막 칸이 …dtl — 서비스 상세 /search/searchdtl?srvcId= · 공지 /portal/ntcmttr/ntcmttrdtl?pstSn= ·
  //     혜택 상세 /portal/benefitV2/…/benefitSrvcDtl?svcSeq=. 내 정보 · 결제 · 민원 신청 · 회원(/mypage · /pay · /minwon · /member · /login)은
  //     …dtl 이어도 개인 화면이라 기록 안 함. 그 밖(메뉴 · 목록 · 혜택 찾기 · 이용안내 메뉴)은 list.
  //   gov.kr(옛 정부24 www): 민원 안내 상세 /mw/AA020InfoCappView.do?CappBizCD= · 정책 글 /portal/gvrnPolicy/view/<번호>?…(11-27 서현 실측,
  //     같은 모양의 다른 메뉴도 /portal/<메뉴>/view/<번호> 로 — 예상). 지자체 소식은 각 시 · 도 사이트로 바로 나감.
  { url: 'plus.gov.kr', why: 'list', exactHost: true, article: '^(?!/(mypage|pay|minwon|member|login)(/|$))[^?]*dtl/?(\\?|$)' },
  { url: 'gov.kr', why: 'list', exactHost: true, article: '^/mw/AA020InfoCappView\\.do\\?|^/portal/[^/?]+/view/[^/?]+' },
  { url: 'google.com/search', why: 'search' },
  { url: 'google.co.kr/search', why: 'search' },
  { url: 'search.naver.com', why: 'search' },
  { url: 'search.daum.net', why: 'search' },
  { url: 'search.shopping.naver.com', why: 'search' },    // 네이버 쇼핑 검색 — search.naver.com 의 하위 도메인이 아니라 따로(11-13 서현)
  { url: 'msearch.shopping.naver.com', why: 'search' },   // 그 모바일
  { url: 'section.blog.naver.com/Search', why: 'search' },          // 블로그 홈 검색(Search/Post.naver?keyword=…)
  { url: 'section.cafe.naver.com/ca-fe/home/search', why: 'search' },  // 카페 홈 검색
  // 티스토리 블로그 관리 화면(11-30 서현 "글쓰기 탭 제외"): 블로그이름.tistory.com/manage/… = 글쓰기 · 통계 · 설정. 쓰는 중인 글 · 블로그 설정이 보임.
  { url: 'tistory.com', why: 'edit', path: '^/manage(/|$)' },
  { url: 'tistory.com', why: 'search', path: '^/search(/|$)' },   // 티스토리 검색(11-30 서현): www.tistory.com/search?keyword= · 각 블로그 안 검색 /search/<말>. 글 = /entry/… · /<번호>
  // 티스토리 본사 화면(www.tistory.com) = 글이 없는 곳(11-30 서현: 홈 /?category= · 피드 /feed · 스킨 /userskin). 글은 각 블로그
  //   하위 도메인(블로그이름.tistory.com)에만 있어 이 줄에 안 걸림. 로그인 /auth 는 위 login 줄 · 검색은 바로 위 search 줄이 먼저 걸림.
  //   홈 /?category= 가 일반 첫 화면 규칙에 안 걸린 이유: ?쿼리가 붙은 첫 화면은 글일 수 있어(워드프레스 /?p=123) 일부러 안 거는 규칙.
  { url: 'tistory.com', why: 'list', exactHost: true },
  // 티스토리 블로그 카테고리 · 태그 · 보관함 · 첫 화면(#90, 11-30 서현): 블로그 설정 · 스킨에 따라 글 목록(제목 · 요약)이기도, 글 본문 통째이기도 함
  //   → 주소로 못 가름. 화면에 글 본문 칸(1-stream SITE_BOXES 티스토리 칸과 같은 선택자)이 하나도 없을 때만 목록(unlessSel, 0-core skipMatch).
  //   본문 칸이 있으면 기록(11-30 원칙: 본문이 뜰 수 있는 화면은 막지 않음). 글 /entry/… · /<번호> 는 경로 모양이 달라 안 걸림. /m = 모바일.
  { url: 'tistory.com', why: 'list', path: '^(/m)?(/(category|tag|archive)(/.*)?)?$', unlessSel: '.tt_article_useless_p_margin, .contents_style' },
  { url: 'velog.io/search', why: 'search', exactHost: true },     // velog 검색(11-30 서현 실측: 내리면 결과가 계속 붙음)
  // velog 나머지 = 글 목록(홈 · 트렌딩 · 최신 · 피드 · 태그 · 내 정보 목록 · 글쓴이 글 목록 · 시리즈). 글 = /@글쓴이/<글 주소>.
  //   /@글쓴이/posts · /series/… · /about 은 목록 · 소개 화면이라 글 모양에서 뺀다. 주소 모양 = 예상(서현 실측 전).
  { url: 'velog.io', why: 'edit', exactHost: true, path: '^/write$' },   // velog 글쓰기(?id= 고쳐 쓰기 포함)
  { url: 'velog.io', why: 'list', exactHost: true, article: '^/@[^/]+/(?!(posts|series|about)(/|\\?|$))[^/?]+' },
  { url: 'google.com', why: 'home', exact: true },
  { url: 'google.co.kr', why: 'home', exact: true },
  { url: 'google.com/webhp', why: 'home', exact: true },
  { url: 'naver.com', why: 'home', exact: true },
  { url: 'm.naver.com', why: 'home', exact: true },
  { url: 'daum.net', why: 'home', exact: true },
  { url: 'm.daum.net', why: 'home', exact: true },
  { url: 'shopping.naver.com', why: 'home', exact: true },
  { url: 'shopping.naver.com/ns/home', why: 'home', exact: true },
  // 모든 사이트 첫 화면(#80, 11-26 서현 "첫 화면이면 다 제외 · 보수적으로 본문만"). 조건은 0-core skipMatch home 주석.
  //   except = 첫 화면이 곧 글일 수 있는 곳은 기록(노션 공개 페이지 notion.site · oopy.io · super.site, GitHub Pages,
  //   블로그스팟, docs.* 문서 사이트). 자기 도메인 워드프레스 블로그 · 행사 안내 사이트는 못 가림 — 보이면 여기 더한다.
  //   사전 확인(home-check.md 38곳): 기사 · 글 오탐 0, 홈 32곳 걸림. 놓친 곳(넘어간 주소)은 아래 exact 줄.
  { url: '(모든 사이트 첫 화면 /)', why: 'home', home: true,
  //   티스토리 · 워드프레스 블로그 첫 화면도 최신 글 본문을 띄우는 스킨이 많아 기록(11-30 서현 원칙 — 아래 네이버 블로그 주석). 본사 www.tistory.com 은 위 list 줄이 먼저 걸림.
    except: '(^|\\.)(notion\\.site|oopy\\.io|super\\.site|github\\.io|blogspot\\.com|tistory\\.com|wordpress\\.com)$|^docs\\.' },
  { url: 'news.kbs.co.kr/news/pc/main/main.html', why: 'home', exact: true },
  { url: 'news.sbs.co.kr/news/newsMain.do', why: 'home', exact: true },
  { url: 'clien.net/service', why: 'home', exact: true },
  { url: 'ko.wikipedia.org/wiki/위키백과:대문', why: 'home', exact: true },
  { url: 'developer.mozilla.org/ko', why: 'home', exact: true },
  { url: 'developer.mozilla.org/en-US', why: 'home', exact: true },
  // 기사 사이트 목록 화면(#86, 11-26 서현 "메뉴 눌러 들어가는 화면들도 제외 · 사이트마다 규칙"): 사이트마다 기사 주소 모양(article)
  //   한 줄 — 그 도메인(exactHost, 하위 도메인 X)에서 주소가 기사 모양이 아니면 글 목록 화면. 메뉴 · 아래 칸 · 2쪽 · 검색 · 바뀐 메뉴까지.
  //   모양은 각 사이트 첫 화면 링크로 확인(11-26, 보고 docs/reports/86.md). zdnet 은 무한 스크롤 줄(사이트 통째)이 이미 막음.
  //   영상 · 포토 화면(11-27 서현 "글 본문 있는 곳만 풀기"): 열어 보고 글 본문이 있는 곳(뉴스1 · MBC 엠빅 · 서울경제 VOD · 연합 유튜브 ·
  //   뉴시스 포토)은 기사 모양에 넣음. 글 없는 곳(한국일보 · JTBC 숏폼, 머니투데이 영상)과 중앙 디지털 스페셜(게임 · 설문, 서현)은 막힘.
  //   문화일보는 앱 브라우저에 차단 화면이 떠 서현이 알려 준 기사 주소로 넣음(11-26). 주소 모양이 다른 특별 기사(연재 · 인터랙티브)는 막힐 수 있음 → 보이면 그 줄을 고친다.
  { url: 'chosun.com', why: 'list', exactHost: true, article: '/20\\d\\d/\\d\\d/\\d\\d/' },   // 조선일보 /<칸>/2026/11/26/<ID>
  { url: 'joongang.co.kr', why: 'list', exactHost: true, article: '^/article/\\d+' },   // 중앙일보
  { url: 'donga.com', why: 'list', exactHost: true, article: '/article/' },   // 동아일보 /news/<칸>/article/all/<날짜>/<번호>/1
  { url: 'hani.co.kr', why: 'list', exactHost: true, article: '/\\d+\\.html' },   // 한겨레 /arti/<칸>/<번호>.html
  { url: 'khan.co.kr', why: 'list', exactHost: true, article: '/article/\\d+' },   // 경향신문(뉴스레터 /newsletter/…/article/ · 영어 /en/article/ 도 기사)
  { url: 'hankookilbo.com', why: 'list', exactHost: true, article: '^/news/article/' },   // 한국일보
  { url: 'kmib.co.kr', why: 'list', exactHost: true, article: '^/article/\\d+|arcid=' },   // 국민일보(옛 view.asp?arcid=)
  { url: 'segye.com', why: 'list', exactHost: true, article: '^/newsView/\\d+' },   // 세계일보
  { url: 'seoul.co.kr', why: 'list', exactHost: true, article: '/20\\d\\d/\\d\\d/\\d\\d/\\d+|newsView\\.php' },   // 서울신문(옛 newsView.php?id=)
  { url: 'yna.co.kr', why: 'list', exactHost: true, article: '^/view/|^/channel/articles\\?vid=' },   // 연합뉴스 /view/AKR… (유튜브 본문 /channel/articles?vid= 도 글 본문 있음, 11-27)
  { url: 'news1.kr', why: 'list', exactHost: true, article: '/\\d{6,}/?($|\\?)|^/videos/\\d+' },   // 뉴스1 /<칸>/<칸>/<번호> · 영상 /videos/<번호>(글 본문 있음, 11-27)
  { url: 'newsis.com', why: 'list', exactHost: true, article: '^/view/|graview/?\\?id=' },   // 뉴시스 (포토 /photo/graview/?id= 도 사진 설명 글 있음, 11-27)
  { url: 'mobile.newsis.com', why: 'list', exactHost: true, article: '^/view/' },   // 뉴시스 모바일(예상: PC 와 같은 모양)
  { url: 'mk.co.kr', why: 'list', exactHost: true, article: '/\\d{7,}/?($|\\?)' },   // 매일경제 /news/<칸>/<번호>
  { url: 'hankyung.com', why: 'list', exactHost: true, article: '/article/\\d{8,}' },   // 한국경제 /article/<번호>
  { url: 'mt.co.kr', why: 'list', exactHost: true, article: '/20\\d\\d/\\d\\d/\\d\\d/\\d{10,}|mtview\\.php' },   // 머니투데이(옛 mtview.php?no=)
  { url: 'sedaily.com', why: 'list', exactHost: true, article: '^/article/\\d+|NewsView|^/vod/(short/)?\\d+' },   // 서울경제(옛 NewsView · 영상 /vod/ — 글 본문 있음, 11-27)
  { url: 'edaily.co.kr', why: 'list', exactHost: true, article: '[?&]newsId=' },   // 이데일리 /News/Read?newsId=
  { url: 'biz.heraldcorp.com', why: 'list', exactHost: true, article: '^/article/\\d+' },   // 헤럴드경제
  { url: 'asiae.co.kr', why: 'list', exactHost: true, article: '^/article/(.+/)?\\d{10,}' },   // 아시아경제(심층 /article/in-depth/<번호> 도 기사)
  { url: 'fnnews.com', why: 'list', exactHost: true, article: '^/news/\\d{10,}' },   // 파이낸셜뉴스
  { url: 'news.kbs.co.kr', why: 'list', exactHost: true, article: 'view\\.do\\?.*ncd=' },   // KBS /news/pc/view/view.do?ncd=
  { url: 'imnews.imbc.com', why: 'list', exactHost: true, article: '/(article|original)/.*\\d+_\\d+\\.html' },   // MBC(엠빅 · 14F 영상 /original/…/<번호>_<번호>.html 도 짧은 글 본문 있음, 11-27) — /news/2026/<칸>/article/<번호>_<번호>.html
  { url: 'news.sbs.co.kr', why: 'list', exactHost: true, article: 'endPage\\.do\\?.*news_?[iI]d=' },   // SBS /news/endPage.do?news_id=
  { url: 'ytn.co.kr', why: 'list', exactHost: true, article: '^/_[a-z]n/\\d+_\\d+|view\\.php' },   // YTN /_ln/<칸>_<번호>(옛 /_sn/ 등)
  { url: 'news.jtbc.co.kr', why: 'list', exactHost: true, article: '^/article/[A-Z]{2}\\d+' },   // JTBC /article/NB…
  { url: 'nocutnews.co.kr', why: 'list', exactHost: true, article: '^/news/\\d+' },   // 노컷뉴스
  { url: 'ohmynews.com', why: 'list', exactHost: true, article: '[?&]CNTN_CD=' },   // 오마이뉴스 at_pg.aspx?CNTN_CD=
  { url: 'pressian.com', why: 'list', exactHost: true, article: '^/pages/articles/\\d+' },   // 프레시안
  { url: 'mediatoday.co.kr', why: 'list', exactHost: true, article: 'articleView\\.html\\?idxno=' },   // 미디어오늘
  { url: 'sisain.co.kr', why: 'list', exactHost: true, article: 'articleView\\.html\\?idxno=' },   // 시사IN
  { url: 'etnews.com', why: 'list', exactHost: true, article: '^/\\d{14}' },   // 전자신문 /<14자리>
  { url: 'm.etnews.com', why: 'list', exactHost: true, article: '^/\\d{14}' },   // 전자신문 모바일(예상)
  { url: 'inews24.com', why: 'list', exactHost: true, article: '^/(v|view)/\\d+' },   // 아이뉴스24 /v/ · /view/
  { url: 'm.inews24.com', why: 'list', exactHost: true, article: '^/(v|view)/\\d+' },   // 아이뉴스24 모바일 /v/
  { url: 'bloter.net', why: 'list', exactHost: true, article: 'articleView\\.html\\?idxno=' },   // 블로터
  { url: 'dt.co.kr', why: 'list', exactHost: true, article: '^/article/\\d+' },   // 디지털타임스
  { url: 'techm.kr', why: 'list', exactHost: true, article: 'articleView\\.html\\?idxno=' },   // 테크M(블로터와 같은 뉴스 프로그램, 예상)
  { url: 'boannews.com', why: 'list', exactHost: true, article: 'articleView\\.html\\?idxno=' },   // 보안뉴스
  { url: 'munhwa.com', why: 'list', exactHost: true, article: '/article/\\d+' },   // 문화일보 /article/<번호>(11-26 서현 확인 — /society · /video 가 기록되던 것)
  // 네이버 블로그 섹션(section.blog.naver.com): 블로그 홈 · 주제별 글 · 검색 = 전부 글 목록(11-26 서현 "네이버 블로그 본문만").
  //   글은 blog.naver.com · m.blog.naver.com 이라 안 걸림. 검색 화면은 위 search 줄이 먼저 걸려 "검색 결과 화면"으로 보인다.
  { url: 'section.blog.naver.com', why: 'list', exactHost: true },
  // 네이버 블로그 글쓴이별 홈(blog.naver.com/<아이디>) · 카테고리 목록(PostList)은 막지 않는다(11-30 서현 "글을 읽었는데 기록이 안 되는 게
  //   훨씬 치명적 — 홈이 이상하게 기록돼도 넘어간다"): 블로그마다 홈 · 목록에 최신 글 본문을 통째로 띄우는 구성이 많다(blog.naver.com/ba4040).
  // JTBC 영상 플레이어(vod.jtbc.co.kr/player/clip/…): 본문 글 없는 동영상 화면, 본문 추출도 안 됨(11-26 서현).
  { url: 'vod.jtbc.co.kr', why: 'video', exactHost: true },
  // 네이버 언론사 홈(media.naver.com/press/<번호>?sid=…): 언론사별 기사 목록 + 무한 스크롤(11-27 서현). 기사는 n.news.naver.com 이라
  //   보통 안 걸림. 혹시 이 도메인에 기사 주소가 있어도 기록되게 /article/ 은 기사 모양으로 둔다(예상 — 앱 브라우저가 네이버를 못 엶).
  { url: 'media.naver.com', why: 'list', exactHost: true, article: '/article/' },
  // 네이버 쇼츠(m.naver.com/shorts/?seedMediaId=…): 짧은 영상 화면(11-27 서현). 그 아래 주소까지. m.naver.com 의 다른 화면은 그대로.
  { url: 'm.naver.com/shorts', why: 'video' },
  // 네이버 스포츠(11-27 서현 "m.sports.naver.com/volleyball/index 같은 화면도 목록"): 종목별 첫 화면 · 목록 · 일정 · 기록 화면.
  //   기사는 /<종목>/article/<언론사>/<번호> 꼴(예상 — 앱 브라우저가 네이버를 못 엶) → /article/ 이 아니면 글 목록 화면. 모바일 · PC.
  { url: 'm.sports.naver.com', why: 'list', exactHost: true, article: '/article/' },
  { url: 'sports.naver.com', why: 'list', exactHost: true, article: '/article/' },
  { url: 'news.naver.com', why: 'list', exactHost: true, article: 'read\\.naver|/article/' },   // 네이버 뉴스 섹션 · 랭킹(기사는 n.news.naver.com, 앱 브라우저가 못 엶 = 예상)
  { url: 'n.news.naver.com', why: 'list', exactHost: true, article: '/article/' },   // 네이버 뉴스 기사 /article/ · /mnews/article/(예상)
  { url: 'm.news.naver.com', why: 'list', exactHost: true, article: 'read\\.naver|/article/' },   // 네이버 뉴스 모바일(예상)
  { url: 'news.daum.net', why: 'list', exactHost: true, article: '^/v/\\d+' },   // 다음 뉴스 섹션(기사는 v.daum.net, 예상)
  { url: 'v.daum.net', why: 'list', exactHost: true, article: '^/v/\\d+' },   // 다음 뉴스 기사(예상)
  { url: 'section.cafe.naver.com/ca-fe/home', why: 'home', exact: true },   // 카페 홈(11-26 서현). 그 아래 검색은 위 search 줄
  // 카페 홈은 주소가 여럿(11-26 서현): PC cafe.naver.com/ca-fe/home · 모바일 m.cafe.naver.com/ca-fe/ (글이 끝없이 붙는 피드).
  //   카페 글 주소(…/ca-fe/web/cafes/…/articles/… · cafe.naver.com/<카페>/<번호>)는 그대로 기록. /home · 맨 앞 주소는 예상으로 같이.
  { url: 'cafe.naver.com', why: 'home', exact: true },
  { url: 'cafe.naver.com/ca-fe/home', why: 'home', exact: true },
  { url: 'm.cafe.naver.com', why: 'home', exact: true },
  { url: 'm.cafe.naver.com/ca-fe', why: 'home', exact: true },
  { url: 'm.cafe.naver.com/ca-fe/home', why: 'home', exact: true },
  // 카페 게시판 목록(11-26 서현 "본문 들어가기 전 목록 페이지도 제외 — 본문만 본다"): /f-e/cafes/<카페>/menus/<게시판>(?viewType=L 등).
  //   글은 같은 /f-e/cafes/<카페>/ 아래 articles 라(예상) 경로 모양(path)으로 menus 만.
  { url: 'cafe.naver.com/f-e/cafes', why: 'list', path: '^/f-e/cafes/\\d+/menus(/|$)' },
  { url: 'cafe.naver.com/ca-fe/home/search', why: 'search' },   // 카페 검색(하위 도메인 m. · section. 도 걸림, 주소 모양 예상)
];
// 이유별 문구 — label = 이유 태그(알림 · 팝업 · 패널), head = 알림 윗줄 · 아이콘 설명, note = 툴바 팝업의 태그 옆 설명
//   quiet = 화면 아래 알림을 안 띄움(아이콘 회색 · 팝업 · 패널은 그대로). 검색은 하루에 수십 번이라 매번 뜨면 방해(#80).
const SKIP_TEXT = {
  search: { label: '검색 결과 화면', head: '검색 결과 화면은 기록하지 않아요', note: '본문이 없는 검색 결과 화면은 기록하지 않아요. 글을 열면 다시 기록돼요', quiet: true },
  login: { label: '로그인 · 회원가입 화면', head: '로그인 · 회원가입 화면은 기록하지 않아요', note: '개인정보가 보일 수 있는 로그인 · 회원가입 화면은 기록하지 않아요. 다른 화면으로 가면 다시 기록돼요', quiet: true },
  chat: { label: '대화 화면', head: '대화 화면은 기록하지 않아요', note: '다른 사람과 주고받는 메시지가 보이는 화면은 기록하지 않아요. 다른 화면으로 가면 다시 기록돼요', quiet: true },
  video: { label: '영상 화면', head: '영상 화면은 기록하지 않아요', note: '본문 글이 없는 동영상 화면은 기록하지 않아요. 글을 열면 다시 기록돼요', quiet: true },
  list: { label: '글 목록 화면', head: '글 목록 화면은 기록하지 않아요', note: '본문이 없는 글 목록 화면(게시판 · 기사 목록)은 기록하지 않아요. 글을 열면 다시 기록돼요', quiet: true },
  home: { label: '포털 첫 화면', head: '첫 화면은 기록하지 않아요', note: '본문이 없는 첫 화면은 기록하지 않아요. 글을 열면 다시 기록돼요', quiet: true },
  infinite: { label: '무한 스크롤 사이트', head: '이 사이트는 기록할 수 없어요', note: '읽는 동안 다음 글이 끝없이 이어 붙는 사이트예요' },
  edit: { label: '글쓰기 · 관리 화면', head: '글쓰기 · 관리 화면은 기록하지 않아요', note: '내가 쓰는 중인 글이나 블로그 설정이 보이는 화면은 기록하지 않아요. 다른 화면으로 가면 다시 기록돼요', quiet: true },
  excluded: { label: '수집 제외 사이트', head: '이 사이트는 기록하지 않아요', note: '웹 설정에서 수집 제외로 지정한 사이트예요' },
};
const ICON = (off) => ({ 16: `icons/icon16${off}.png`, 32: `icons/icon32${off}.png`, 48: `icons/icon48${off}.png`, 128: `icons/icon128${off}.png` });

// ============================================================================
// 버전 자리 — 버전 파일이 Object.assign(VERSION, {...}) 로 채운다
// ============================================================================
const VERSION = {
  mode: null,                       // 'download' | 'server' — start 기록의 mode, sink 선택. 안 채우면 put 이 오류
  ready: Promise.resolve(),         // 버전 파일이 storage 에서 읽을 것이 있으면 그 약속
  async gate() { return null; },    // 기록 시작 거절 사유(why) 또는 null
  tester() { return null; },        // start 기록의 tester
  onStop() {},                      // 정지 뒤 할 일 (reason 을 받는다)
  status() { return {}; },          // status 응답에 덧붙일 것
  async after() {},                 // server 모드: 기록 하나가 로그에 쌓인 뒤 (serial 안 — put 이 기다린다. 여기서 serial 을 기다리면 멈춘다)
  async beforeStart() {},           // 새 세션이 직전 로그를 지우기 전에 (serial 안 — 여기서 serial 을 기다리면 멈춘다)
  skipRules() { return []; },       // 기록 안 할 주소 규칙 더하기 [{ url, why }] (#49, 실사용 = 수집 제외 URL)
  skipInfo() { return null; },      // 그 규칙 목록 상태 { kind, n, at, err, mine } — 디버그 패널 표시용 (#49)
};

// ============================================================================
// 세션 상태
// ============================================================================
function emptyState() {
  return {
    sessionId: null,
    epoch: 0,
    recording: false,
    query: null,
    scenario: null,       // 읽는 목적 (테스트 모드, 기록 시작 전 팝업에서)
    seq: 0,              // 기록 로그 번호. 도착 순서 = 저장 순서
    tabPage: {},         // tabId → pageId (지금 그 탭이 보여주는 글)
    tabSeg: {},          // tabId → segId  (지금 그 탭에서 열린 구간)
    lastVisit: null,     // 같은 곳 연속 기록 방지용
    pagePids: {},        // pageId → [pid] (팝업 진행 표시용. 기록 데이터 아님)
    lastActAt: 0,        // 무동작 시계: 마지막 움직임 시각 (기록 데이터 아님)
    awaySince: null,     // 크롬을 떠난 시각. null = 크롬 안
    lastAwayMs: null,    // 지난번 크롬 밖에 있던 시간 (패널 표시용)
    lastActSrc: null,    // 마지막 움직임이 어디서 왔나 (패널 표시용): input · tab · window · start · test
    idleErr: null,       // 무동작 시계 쪽 마지막 실패 원문 (패널 표시용)
    idleTest: false,     // 패널 "빠른 시험" (디버그). 새 세션은 언제나 꺼진 채 시작
    skipTabs: {},        // tabId → { rule, why } (#49, 아이콘을 회색으로 바꾼 탭 · 팝업 "기록 일시 정지". 기록 데이터 아님)
  };
}

let S = emptyState();
const ready = chrome.storage.local.get(K_SESS).then((r) => {
  if (r[K_SESS]) S = Object.assign(emptyState(), r[K_SESS]);   // 필드가 늘어난 뒤의 옛 상태 대비
});

let chain = Promise.resolve();
function serial(fn) {
  const p = chain.then(() => ready).then(() => VERSION.ready).then(fn);
  chain = p.catch(() => {});
  return p;
}

function saveState() { return chrome.storage.local.set({ [K_SESS]: S }); }
function tNow() { return Date.now() - S.epoch; }

// ============================================================================
// put — 모든 기록이 지나가는 유일한 입구. 모드와 무관하다.
// ============================================================================
async function put(rec) {
  const r = Object.assign({ seq: S.seq, ts: Date.now(), sessionId: S.sessionId }, rec);
  S.seq++;
  await chrome.storage.local.set({ [REC + String(r.seq).padStart(8, '0')]: r });
  await saveState();
  await SINKS[VERSION.mode].after(r);   // server 모드: 자르기 상태 저장까지 기다린다 — 그 전에 꺼지면 세션을 놓친다
  return r;
}

async function removeLog() {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith(REC));
  if (keys.length) await chrome.storage.local.remove(keys);
}

async function readLog() {
  const all = await chrome.storage.local.get(null);
  return Object.keys(all).filter((k) => k.startsWith(REC)).sort().map((k) => all[k]);
}

// ============================================================================
// sink — 로그를 누가 소비하나. 여기만 모드별로 다르다.
// ============================================================================
const SINKS = {
  download: {
    after() { /* 쌓아두기만 한다. export 버튼이 소비한다. */ },
  },
  server: {
    // 자르기 · 보내기는 버전 파일이 한다(#34). 로그 형식은 그대로 쓴다.
    after(r) { return VERSION.after(r); },
  },
};

function cleanField(v, max) {
  const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  return t.slice(0, max);
}

function visit(tabId, reason) {
  if (!S.recording) return null;
  const pageId = tabId != null ? (S.tabPage[tabId] || null) : null;   // null = 수집 안 되는 곳
  const segId = tabId != null ? (S.tabSeg[tabId] || null) : null;
  const key = segId + '|' + pageId + '|' + tabId;
  if (S.lastVisit === key) return null;
  S.lastVisit = key;
  return put({ k: 'visit', t: tNow(), pageId, segId, tabId, reason });
}

// ============================================================================
// 무동작 시계 (#26, 헤더 참고)
// ============================================================================
function idleInfo() {
  return { lastActAt: S.lastActAt, awaySince: S.awaySince, lastAwayMs: S.lastAwayMs,
    src: S.lastActSrc, err: S.idleErr,
    inMs: S.idleTest ? IDLE_TEST.in : IDLE_IN_MS, outMs: S.idleTest ? IDLE_TEST.out : IDLE_OUT_MS,
    test: !!S.idleTest };
}

// 시간을 넘겼나. 시계를 고치기 전에 본다 — 알람 사이에 돌아와도 넘긴 시간은 잡힌다.
function idleOver(now) {
  if (!S.recording) return false;
  const c = idleInfo();
  if (S.awaySince != null) return now - S.awaySince > c.outMs;
  return now - S.lastActAt > c.inMs;
}

// 자동 정지 = 정지 버튼과 같은 동작. 크롬 안 · 밖 모두 이유는 'idle'(기록 형식의 기존 값, 새 값을 만들지 않는다).
function idleStop() {
  return handlers.stop({ reason: 'idle' });
}

// 움직임이 있었다. 크롬 밖에 있었으면 돌아온 것이다. src = 어디서 왔나(패널 표시용).
async function moved(now, src) {
  if (!S.recording) return;
  if (idleOver(now)) return idleStop();
  if (S.awaySince != null) { S.lastAwayMs = now - S.awaySince; S.awaySince = null; }
  S.lastActAt = now;
  S.lastActSrc = src || null;
  await saveState();
}

// 무동작 시계 쪽 실패는 삼키지 않는다 — 콘솔과 패널(idleInfo.err)에 원문 (#26).
//   리스너는 serial 의 약속을 받지 않으므로 여기서 받아 둔다. 안 받으면 자동 정지가 조용히 안 일어난다.
function idleFail(where) {
  return (e) => {
    const m = where + ': ' + ((e && e.message) || String(e));
    console.warn('[RBC] 무동작 시계 실패', m);
    S.idleErr = m;
  };
}

// 크롬을 떠났다 (다른 앱으로 · 모든 창이 포커스를 잃음).
async function wentAway(now) {
  if (!S.recording || S.awaySince != null) return;
  if (idleOver(now)) return idleStop();
  S.awaySince = now;
  await saveState();
}

// 알람마다: 크롬 안팎을 다시 확인한다. 포커스 이벤트를 놓쳤어도(서비스 워커가 꺼져 있었음) 여기서 맞춰진다.
async function idleCheck() {
  if (!S.recording) { await chrome.alarms.clear(IDLE_ALARM); return; }
  const now = Date.now();
  const w = await chrome.windows.getLastFocused();          // 실패하면 판정하지 않고 idleFail 로 (크롬 밖으로 치지 않는다)
  if (!w || !w.focused) await wentAway(now);
  else if (S.awaySince != null) return moved(now, 'window'); // 돌아왔는데 이벤트를 놓쳤다
  S.idleErr = null;
  if (idleOver(now)) return idleStop();
}

function idleAlarmOn() {
  // create 는 이미 있는 알람의 주기를 처음부터 다시 잰다 — 깨어날 때마다 부르면 알람이 영영 안 울릴 수 있어서 없을 때만
  return chrome.alarms.get(IDLE_ALARM).then((a) => {
    if (!a) return chrome.alarms.create(IDLE_ALARM, { periodInMinutes: 0.5 });
  });
}

// ============================================================================
// pageDelta — page 기록에 바뀐 문단만 쓰기 (#91)
//   탭은 글이 바뀔 때마다 문단 목록 전체(살아 있는 것 + retired)를 보낸다. 그걸 그대로 쓰면 ChatGPT 처럼 답이
//   흘러나오는 글은 로그 · 서버 청크가 제곱으로 불어났다(BE 세션 548: 약 25만 자 목록을 143번).
//   그래서 같은 글(pageId)에서 직전에 로그에 쓴 값과 문단 하나를 통째로(JSON) 비교해 한 칸이라도 다른 것만 쓴다.
//   order 만 바뀐 문단 · retired 로 바뀐 문단도 다르므로 쓴다.
//   합친 결과가 전체를 쓸 때와 같은 이유: assemble()(그리고 BE ChunkAssembler)은 pid 마다 마지막 값을 쓰고
//     자리는 처음 들어온 자리다. 안 쓴 문단은 직전에 쓴 값 = 그 값 그대로이고, 새 pid 가 처음 들어오는 기록도 같다.
//   page 기록 자체는 언제나 쓴다(바뀐 문단이 0개여도) — 글 · 구간의 첫 기록(meta · segments)과
//     bundle session.records(로그 줄 수)가 전체를 쓸 때와 같아야 해서.
//   전제: 로그 전체가 합쳐질 때만 같다. 서버 청크가 빠진 채 합쳐지면(BE 는 빈 번호가 있어도 받은 만큼 합침)
//     예전에는 다음 page 기록의 전체 목록이 메웠지만 이제는 그 청크 안의 문단 변경이 빠진다.
//   기억은 put 이 끝난 뒤(commit)에만 고친다. put 이 실패하면 그 글의 기억을 버린다(forget) → 다음 기록이 전체 + meta.
//     "실패면 기억을 안 고친다"로는 모자랐다: 기록 줄은 로그에 들어갔는데 뒤따르는 세션 상태 저장이 실패하면
//     로그엔 새 값, 기억엔 옛 값이 남고, 문단이 옛 값으로 돌아오면 "이미 씀"으로 건너뛰어 마지막 값이 틀어졌다
//     (retired 의 order 가 살아 있는 수에 따라 갔다 오는 경우, page-delta-check 가 저장 실패 위치를 나눠 찾음).
//   서비스 워커가 꺼졌다 켜져 기억을 잃으면 그 글은 전체를 한 번 더 쓴다(크기만 늘고 결과는 같음).
//   한계: retired 의 order = 살아 있는 수 + k 라서 살아 있는 문단이 늘면 retired 전부가 다시 쓰인다(형식 동결).
//   meta(글 표지: 주소 · 제목 · 설정 · 설명문, 약 3,700자)는 그 글 안 구간(pageId, segId)의 첫 page 기록에만 싣는다.
//     assemble 은 meta 를 글의 첫 page 기록에서, 구간 주소(segments.url)를 그 글 안 구간의 첫 page 기록에서만 읽는다
//     — 글의 첫 기록은 언제나 그 글 안 어떤 구간의 첫 기록이다. 기억을 잃으면(워커 재시작) 다시 싣는다(안전 쪽).
//   패널용 글자 수: wroteChars = 이번에 실제로 쓴 문단 + meta, fullChars = 옛 방식(meta + 문단 전체)이었다면.
// ============================================================================
let PAGE_MEM = { sessionId: null, pages: new Map(), segs: new Set() };   // pageId → Map(pid → JSON) · meta 를 실은 [pageId, segId]
function pageDelta(pageId, segId, all, meta) {
  if (PAGE_MEM.sessionId !== S.sessionId) PAGE_MEM = { sessionId: S.sessionId, pages: new Map(), segs: new Set() };
  const mem = PAGE_MEM;
  const sent = mem.pages.get(pageId);
  const segKey = JSON.stringify([pageId, segId]);
  const needMeta = !mem.segs.has(segKey);
  const changed = [], keys = [];
  const metaChars = meta === undefined ? 0 : JSON.stringify(meta).length;
  let wroteChars = needMeta ? metaChars : 0, fullChars = metaChars;
  const last = new Map();                          // 한 목록 안에 같은 pid 가 두 번이면 assemble 처럼 뒤의 값 (자리는 앞)
  for (const p of all) {
    const j = JSON.stringify(p);                   // 문단마다 한 번만 글자로 바꾼다
    fullChars += j.length;
    last.set(p.pid, { p, j });
  }
  for (const { p, j } of last.values()) {
    if (sent && sent.get(p.pid) === j) continue;
    changed.push(p); keys.push(j);
    wroteChars += j.length;
  }
  return {
    changed, needMeta, wroteChars, fullChars,
    commit() {
      if (mem !== PAGE_MEM) return;                // 그사이 새 세션
      let s = mem.pages.get(pageId);
      if (!s) mem.pages.set(pageId, (s = new Map()));
      changed.forEach((p, i) => s.set(p.pid, keys[i]));
      mem.segs.add(segKey);
    },
    forget() {                                     // 저장이 어디서 실패했든(기록 줄이 들어갔든 아니든) 맞는 쪽
      if (mem !== PAGE_MEM) return;
      mem.pages.delete(pageId);
      for (const k of [...mem.segs]) if (JSON.parse(k)[0] === pageId) mem.segs.delete(k);
    },
  };
}

// ============================================================================
// assemble — 로그 → bundle. 순수 함수 (storage 를 안 만진다).
//   BE 가 같은 함수를 Java 로 옮겨 쓴다(JustInNeed-BE ChunkAssembler.java, #34). 여기를 바꾸면 그쪽과
//   정답 파일(BE src/test/resources/chunk-assembly/, tools/chunks-to-bundle.js 로 다시 만듦)도 같이 바꾼다.
// ============================================================================
function assemble(log) {
  let startRec = null, stopRec = null, query = null;
  // tester 는 start 기록에서만 온다. 동의 게이트 이전 로그면 null
  const visits = [];
  const pages = {};          // pageId → { meta, paras: Map, events: [], segs: Map }
  const segFlushes = {};      // segId → { pageId, ns: Set, dup: 수 }

  // 1회차: 세션 · 방문 · 페이지. 로그 안의 도착 순서와 무관하게 페이지가 먼저 모인다.
  //   (첫 틱에 page 와 첫 flush 가 거의 동시에 나가므로, flush 가 먼저 저장될 수 있다)
  for (const r of log) {
    if (r.k === 'start') { startRec = r; query = r.query || null; }
    else if (r.k === 'stop') stopRec = r;
    else if (r.k === 'query') query = r.q || null;
    else if (r.k === 'visit') {
      visits.push({ t: r.t, pageId: r.pageId, segId: r.segId, tabId: r.tabId, reason: r.reason });
    } else if (r.k === 'page') {
      const pg = pages[r.pageId] ||
        (pages[r.pageId] = { meta: r.meta, paras: new Map(), events: [], segs: new Map() });
      // 나중 것이 이긴다: 기록 중 splice 로 order 가 바뀌고 사라진 유닛이 retired:true 로 바뀐다(2-units 헤더).
      //   목록에서 빠진 pid 는 지우지 않는다 — 옛 틱이 참조한다.
      for (const p of r.paragraphs || []) pg.paras.set(p.pid, p);
      // 같은 구간의 page record 는 여러 번 온다(유닛 append). 첫 번째가 구간 시작이다.
      if (!pg.segs.has(r.segId)) {
        pg.segs.set(r.segId, { segId: r.segId, tabId: r.tabId, t: r.t, url: r.meta && r.meta.url });
      }
    }
  }

  // 2회차: 조각. (segId, n) 이 같은 조각은 처음 것만 쓴다 — 재전송 대비.
  //   중복은 로그(원본)에 그대로 남고, 여기서만 걸러진다.
  for (const r of log) {
    if (r.k !== 'flush') continue;
    const sc = segFlushes[r.segId] || (segFlushes[r.segId] = { pageId: r.pageId, ns: new Set(), dup: 0 });
    if (r.n != null) {
      if (sc.ns.has(r.n)) { sc.dup++; continue; }
      sc.ns.add(r.n);
    }
    const pg = pages[r.pageId];
    if (!pg) continue;                         // page record 가 끝내 없는 조각 — flushReport 에 남는다
    for (const e of r.events) {
      pg.events.push(Object.assign({}, e, { segId: e.segId || r.segId, tabId: r.tabId }));
    }
  }

  const startedAt = startRec ? new Date(startRec.ts).toISOString() : null;
  const endedAt = stopRec ? new Date(stopRec.ts).toISOString() : null;
  let total = 0;

  const out = [];
  const droppedPages = [];
  const segEnd = {};         // segId → 'closed' | 'unloaded' | 'open'

  for (const [pageId, pg] of Object.entries(pages)) {
    const paragraphs = [...pg.paras.values()].sort((a, b) => a.order - b.order);
    const timeline = pg.events.slice().sort((a, b) => a.t - b.t);   // 안정 정렬
    const segments = [...pg.segs.values()];                          // 시작 순서

    // 구간별 끝 상태: segend 가 있으면 정상 종료. 없으면 마지막 틱 뒤에 pagehide 가
    // 있었는지 본다(bfcache 로 되살아나면 pagehide 뒤에 틱이 또 올 수 있다).
    for (const sg of segments) {
      let lastTick = -1, lastHide = -1, closed = false;
      timeline.forEach((e, i) => {
        if (e.segId !== sg.segId) return;
        if (e.type === 'segend') closed = true;
        else if (e.type === 'tick') lastTick = i;
        else if (e.type === 'pagehide') lastHide = i;
      });
      segEnd[sg.segId] = closed ? 'closed' : (lastHide > lastTick ? 'unloaded' : 'open');
    }

    const ticks = timeline.filter((e) => e.type === 'tick').length;
    // 안전망. 5-recorder 는 첫 틱 전에는 아무것도 안 보내므로 정상이면 여기 걸리는 게 없다.
    const why = !paragraphs.length ? 'no-units' : !ticks ? 'no-ticks' : null;
    if (why) {
      droppedPages.push({
        pageId, reason: why,
        segments: segments.map((g) => ({ segId: g.segId, tabId: g.tabId, url: g.url })),
      });
      continue;
    }

    total += ticks * TICK_MS;
    out.push({
      meta: Object.assign({}, pg.meta, {
        sessionId: startRec ? startRec.sessionId : null,
        startedAt, endedAt,
        focusMs: ticks * TICK_MS,
        pageId,
        segments,                                // 각 구간의 탭 · 시작 시각 · URL
        paragraphs,
      }),
      timeline,
    });
  }

  // 조각 유실 보고. 판정은 여기(export 시점)에서만 한다 — 늦게 오는 조각이 있으므로
  // 도착할 때마다 판단하면 오탐이 난다.
  //   missing  : 0..maxN 중 빠진 번호 → 확실한 유실
  //   end      : closed(segend) / unloaded(pagehide) / open(열려 있거나 꼬리 유실 가능)
  //   orphan   : page record 가 없는 구간의 조각 (조립 불가)
  const flushReport = Object.entries(segFlushes).map(([segId, sc]) => {
    const maxN = sc.ns.size ? Math.max(...sc.ns) : -1;
    const missing = [];
    for (let i = 0; i <= maxN; i++) if (!sc.ns.has(i)) missing.push(i);
    return {
      segId, pageId: sc.pageId, maxN, missing, duplicates: sc.dup,
      end: segEnd[segId] || 'open',
      orphan: !pages[sc.pageId],
    };
  });

  return {
    kind: 'rbc-session',
    bundleVersion: 1,
    session: {
      sessionId: startRec ? startRec.sessionId : null,
      tester: (startRec && startRec.tester) || null,
      startedAt, endedAt,
      stopReason: stopRec ? stopRec.reason : null,
      focusMs: total,
      searchQuery: query,
      scenario: (startRec && startRec.scenario) || null,   // 읽는 목적 (테스트 모드)
      tickMs: TICK_MS,
      records: log.length,
      visits,
      flushReport,
      droppedPages,
    },
    pages: out,
  };
}

// ============================================================================
// 탭 방송 — 각 탭의 최상위 프레임에만. 거기서 6-frames 가 primary 로 보낸다.
// ============================================================================
async function broadcast(msg) {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((t) =>
    chrome.tabs.sendMessage(t.id, msg, { frameId: 0 }).catch(() => {})
    // content script 가 없는 탭(chrome://, 웹스토어 등)은 조용히 실패한다
  ));
}

// mode = 이 확장이 어느 버전인지(패널 표시용, #19). 기록 로그에는 안 들어간다.
function sessionMsg() {
  return {
    rbc: S.recording ? 'start' : 'stop',
    sessionId: S.sessionId, epoch: S.epoch, query: S.query, mode: VERSION.mode,
    idle: idleInfo(),                                      // 패널의 무동작 시계 표시용 (#26)
    skip: skipRules(),                                     // 기록 안 할 주소 규칙 (#49)
    skipInfo: VERSION.skipInfo(),                          // 버전 파일 규칙 목록의 상태 (패널, #49)
  };
}

// 기록 안 할 주소 규칙 (#49) — 이유 문구(SKIP_TEXT)를 실어 탭에 준다
function skipRules() {
  return NO_RECORD_SITES.concat(VERSION.skipRules() || [])
    .map((r) => Object.assign({ label: r.why }, SKIP_TEXT[r.why], r));
}

// 툴바 아이콘 (#49): 걸린 탭만 회색 + 설명. 실패는 콘솔에 원문 — 아이콘은 안내일 뿐이라 기록은 막지 않는다.
function skipBadge(tabId, why) {
  const t = why && SKIP_TEXT[why];
  const title = why ? (t ? `${t.head} (${t.label})` : '기록 안 함: ' + why) : '';   // '' = manifest 기본 제목으로
  return Promise.all([
    chrome.action.setIcon({ tabId, path: ICON(why ? '-off' : '') }),
    chrome.action.setTitle({ tabId, title }),
  ]).catch((e) => console.warn('[RBC] 아이콘 바꾸기 실패', tabId, (e && e.message) || e));
}

function skipTabsText() {
  const out = {};
  for (const [id, v] of Object.entries(S.skipTabs)) out[id] = Object.assign({ label: v.why }, SKIP_TEXT[v.why], v);
  return out;
}

async function skipClearAll() {
  const ids = Object.keys(S.skipTabs).map(Number);
  S.skipTabs = {};
  await Promise.all(ids.map((id) => skipBadge(id, null)));
}

// ============================================================================
// 명령 처리
// ============================================================================
const handlers = {
  // 새로 뜬 content script 가 "지금 세션 중이냐"를 묻는다. 재주입·새 탭 복구 경로.
  // 출석 신호일 뿐이다: 메시지에 페이지 데이터가 없고, sender(탭 URL 등)도 읽지 않으며
  // 아무것도 저장하지 않는다. 탭의 URL·원문은 첫 틱 뒤의 page 기록으로만 들어온다.
  async hello() { return sessionMsg(); },

  // 기록 안 할 주소에 걸렸다 / 풀렸다 (#49). 탭이 판정해 보낸다(rule = 규칙 url, null = 안 걸림). 주소는 안 받는다.
  async skip(m, sender) {
    // 크롬이 미리 열어 둔 화면(주소창에 치는 동안 검색 결과 · 다음 글을 뒤에서 미리 띄움)도 같은 탭 번호로 알려 온다(11-30 서현 실측 —
    //   멀쩡한 블로그 글 탭이 "검색 결과 화면" 회색, 예상 원인). 지금 보이는 문서가 아니면 무시 — 그 화면이 실제로 뜨면 11-session 이 다시 알린다.
    if (sender.documentLifecycle && sender.documentLifecycle !== 'active') return { ok: true, ignored: sender.documentLifecycle };
    const tabId = sender.tab ? sender.tab.id : null;
    const rule = (m && m.rule) || null;
    let changed = false;
    if (rule && S.recording) {
      if (tabId != null) { S.skipTabs[tabId] = { rule, why: m.why || null }; changed = true; await skipBadge(tabId, m.why || null); }
    } else if (tabId != null && S.skipTabs[tabId] !== undefined) {
      delete S.skipTabs[tabId];
      changed = true;
      await skipBadge(tabId, null);
    }
    if (changed) await saveState();                        // 새 문서마다 오는 null 은 대개 바뀐 게 없다
    return { ok: true };
  },

  async start(m) {
    if (S.recording) return sessionMsg();
    // 시작 허락(데이터 수집 버전 = 동의 게이트). 명령 출처(팝업·패널·웹앱)와 무관하게 여기서만 막는다.
    const why = await VERSION.gate();
    if (why) return { ok: false, why };
    // 직전 세션 로그는 여기서 버린다. export 는 그 전에 할 것.
    //   server 모드: 지우기 전에 버전 파일이 남은 기록을 마지막 청크로 잘라 보낼 상자에 옮긴다(#34)
    await VERSION.beforeStart();
    await removeLog();

    S = emptyState();
    S.sessionId = crypto.randomUUID();
    S.epoch = Date.now();
    S.recording = true;
    S.query = (m && m.query) || null;
    S.scenario = cleanField(m && m.scenario, 200) || null;
    S.lastActAt = S.epoch;                                 // 시작 버튼 = 움직임
    S.lastActSrc = 'start';
    await idleAlarmOn();
    await put({ k: 'start', t: 0, query: S.query, scenario: S.scenario, mode: VERSION.mode, tester: VERSION.tester() });
    await broadcast(sessionMsg());
    return sessionMsg();
  },

  async stop(m) {
    if (!S.recording) return sessionMsg();
    const reason = (m && m.reason) || 'user';
    await put({ k: 'stop', t: tNow(), reason });
    S.recording = false;
    await skipClearAll();                                  // 기록 안 하면 "여기선 기록 안 됨" 회색 아이콘도 뜻이 없다 (#49)
    await saveState();
    await chrome.alarms.clear(IDLE_ALARM);
    // reason 은 방송에만 싣는다 — idle 이면 기록하던 탭이 autostop 이벤트를 남긴다(#26)
    await broadcast(Object.assign(sessionMsg(), { reason }));
    VERSION.onStop(reason);
    return sessionMsg();
  },

  async query(m) {
    S.query = (m && m.q) || null;
    if (S.recording) await put({ k: 'query', t: tNow(), q: S.query });
    else await saveState();
    return { ok: true };
  },

  // 한 탭이 어떤 글의 기록 구간을 시작했다.
  async page(m, sender) {
    if (m.sessionId !== S.sessionId) return { ok: false, why: 'stale-session' };
    const tabId = sender.tab ? sender.tab.id : null;
    if (tabId != null) { S.tabPage[tabId] = m.pageId; S.tabSeg[tabId] = m.segId; }
    // 진행 표시용 유닛 수 = 페이지별 pid 합집합 (assemble 과 같은 규칙)
    const known = new Set(S.pagePids[m.pageId] || []);
    for (const p of m.paragraphs || []) known.add(p.pid);
    S.pagePids[m.pageId] = [...known];
    // 로그에는 바뀐 문단만 쓴다 (#91, 위 pageDelta 주석). 탭은 여전히 전체 목록을 보낸다.
    const t = tNow();                            // 받은 시각 — 비교에 걸린 시간이 t 에 섞이지 않게 먼저
    const all = m.paragraphs || [];
    const d = pageDelta(m.pageId, m.segId, all, m.meta);
    try {
      await put(Object.assign({ k: 'page', t, pageId: m.pageId, segId: m.segId, tabId },
        d.needMeta ? { meta: m.meta } : null,    // meta 는 구간 첫 기록에만 (pageDelta 주석)
        { paragraphs: d.changed }));
    } catch (e) {
      d.forget();                                // 실패는 그대로 던진다(탭 연결 표시) — 기억만 버린다
      throw e;
    }
    d.commit();                                  // 로그에 들어간 뒤에만 "썼다"로 기억한다
    await visit(tabId, 'enter');
    return { ok: true, pageWrote: d.changed.length, pageTotal: all.length, pageChars: [d.wroteChars, d.fullChars] };
  },

  // timeline 조각. 세션이 멈춘 뒤에 도착해도 받는다 — 정지 직전 조각이 늦게 온다.
  async flush(m, sender) {
    if (m.sessionId !== S.sessionId) return { ok: false, why: 'stale-session' };
    if (!m.events || !m.events.length) return { ok: true };
    const tabId = sender.tab ? sender.tab.id : null;
    await put({ k: 'flush', pageId: m.pageId, segId: m.segId, n: m.n, tabId, events: m.events });
    return { ok: true };
  },

  // 탭의 입력이 있었다 (#26). 모든 탭 · 프레임이 보낸다 — 기록 중이 아니면 아무것도 안 한다.
  //   탭 · URL 은 보지 않고 저장하지 않는다. 시각만 고친다.
  async activity() {
    // 크롬 밖으로 잡혀 있는데 입력이 왔다: 맥은 다른 앱을 쓰는 중에 뒤에 보이는 크롬 창 위로 마우스만 지나가도 입력이 온다.
    //   그걸 "돌아옴"으로 치면 크롬 밖 시계가 처음부터 다시 잰다 → 크롬 창이 정말 앞에 있을 때만 돌아온 것으로 본다.
    if (S.recording && S.awaySince != null) {
      const w = await chrome.windows.getLastFocused();
      if (!w || !w.focused) return { ok: true };
    }
    await moved(Date.now(), 'input');
    return { ok: true };
  },

  // 패널의 무동작 시계 표시 (#26). 읽기만 한다.
  async idle() {
    return Object.assign({ ok: true, recording: S.recording }, idleInfo());
  },

  // 패널 "빠른 시험" 켜기 · 끄기 (#26, 디버그). 기록 중에만 — 시작할 때마다 꺼지므로 참가자 기록에 남지 않는다.
  //   켜고 끄는 것도 움직임으로 친다(누른 순간부터 잰다).
  async idletest(m) {
    if (S.recording) {
      S.idleTest = !!(m && m.on);
      S.lastActAt = Date.now();
      S.lastActSrc = 'test';
      await saveState();
    }
    return Object.assign({ ok: true, recording: S.recording }, idleInfo());
  },

  // 내보내기 = 로그 → bundle. 실사용 버전에도 둔다(10-31 서현) — 패널 [내보내기] 가 쓴다.
  async export() {
    return assemble(await readLog());
  },

  // 팝업이 1초마다 묻는다. 로그를 읽지 않는다 (S 와 버전 파일의 상태만).
  async status() {
    const pids = Object.values(S.pagePids);
    return Object.assign({
      ok: true,
      mode: VERSION.mode,
      recording: S.recording,
      sessionId: S.sessionId,
      startedAt: S.epoch || null,
      query: S.query,
      scenario: S.scenario,
      pages: pids.length,
      units: pids.reduce((n, a) => n + a.length, 0),
      records: S.seq,
      skipTabs: skipTabsText(),                            // 팝업: 지금 탭이 기록 안 하는 사이트면 "기록 일시 정지" (#49)
    }, VERSION.status());
  },
};

// ============================================================================
// 프레임 중계 (#93) — 한 탭 안의 프레임끼리 주고받는 명령 · 답을 여기서 옮겨 준다.
//   전에는 6-frames 가 window.postMessage(msg, '*') 로 주고받아 페이지 스크립트가 같은 모양을 흉내 낼 수 있었고
//   (기록 정지 · primary 뽑기 · 검색어 · 청킹 크기), 명령에 실린 sessionId · 검색어를 광고 iframe 도 읽을 수 있었다.
//   chrome.runtime 메시지는 페이지가 보지도 만들지도 못한다.
//     명령(to 'all')  = 최상위 프레임(frameId 0)만 보낼 수 있다 → 같은 탭의 모든 프레임에. 최상위도 다시 받지만
//                       이미 적용한 id 라 버린다(6-frames seenMsg).
//     답(to 'top')    = iframe 이 보낸다 → 같은 탭의 최상위에만.
//   탭은 메시지 값이 아니라 sender.tab 에서 읽는다. 허용한 종류만 옮긴다.
//   serial 밖에서 바로 보낸다 — 줄에 세우면 page · flush 저장 뒤로 밀려 primary 뽑기(400ms 창)를 넘길 수 있고,
//   serial 안에서 탭의 답을 기다리는 명령(label 등)과 서로 막힐 수 있다. 저장소를 건드리지 않으므로 줄이 필요 없다.
//   명령(to 'all')의 배달 실패는 버린다 — content script 없는 프레임만 있는 탭 등 정상인 경우다.
//   답(to 'top')의 배달 실패는 이상(최상위 content script 고아 등)이라 크롬 오류 원문을 답에 싣는다 → iframe 의 11-session 이
//   패널 연결 표시(relay/bg: …)에 남긴다. 그래서 답은 배달을 기다린다(serial 밖이라 다른 메시지를 막지 않는다).
const RELAY_CMD = new Set(['scan', 'primary', 'focus', 'query', 'chunk', 'start', 'stop', 'overlay', 'list', 'label', 'evallist', 'quiet']);   // quiet = #96
const RELAY_RES = new Set(['scan', 'stat', 'reelect', 'list']);
async function relay(m, sender) {
  const tabId = sender && sender.tab ? sender.tab.id : null;
  const msg = m && m.msg;
  if (tabId == null) return { ok: false, why: 'relay-no-tab' };
  if (!msg || typeof msg !== 'object') return { ok: false, why: 'relay-no-msg' };
  if (m.to === 'all') {
    if (sender.frameId !== 0) return { ok: false, why: 'relay-not-top' };
    if (!RELAY_CMD.has(msg.cmd)) return { ok: false, why: 'relay-cmd' };
    chrome.tabs.sendMessage(tabId, { rbc: 'frames', msg }).catch(() => {});
    return { ok: true };
  }
  if (m.to === 'top') {
    if (!RELAY_RES.has(msg.res)) return { ok: false, why: 'relay-res' };
    try {
      await chrome.tabs.sendMessage(tabId, { rbc: 'frames', msg }, { frameId: 0 });
    } catch (e) {
      return { ok: false, why: 'relay-top: ' + ((e && e.message) || String(e)) };
    }
    return { ok: true };
  }
  return { ok: false, why: 'relay-to' };
}

async function handle(m, sender) {
  if (m && m.rbc === 'relay') return relay(m, sender || {});   // serial 밖 (위 주석)
  const fn = handlers[m && m.rbc];
  if (!fn) return { ok: false, why: 'unknown-command' };
  return serial(() => fn(m, sender || {}));
}

// ============================================================================
// 리스너 — 최상위에서 동기 등록
// ============================================================================
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (!m || !m.rbc) return false;
  handle(m, sender).then(reply, (e) => reply({ ok: false, why: String(e) }));
  return true;                                    // 비동기 응답
});

// 방문 순서: 탭 전환. null = 수집 안 되는 페이지로 감. 탭 전환은 움직임이다(#26).
chrome.tabs.onActivated.addListener(({ tabId }) => serial(async () => {
  await moved(Date.now(), 'tab');
  return visit(tabId, 'tab');
}).catch(idleFail('탭 전환')));

// 방문 순서: 창 전환 (다른 앱으로 가면 windowId = NONE). 무동작 시계의 크롬 안팎도 여기서(#26).
chrome.windows.onFocusChanged.addListener((windowId) => serial(async () => {
  if (!S.recording) return;
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    await wentAway(Date.now());
    return visit(null, 'window-blur');
  }
  await moved(Date.now(), 'window');
  const [t] = await chrome.tabs.query({ active: true, windowId });
  if (t) return visit(t.id, 'window');
}).catch(idleFail('창 전환')));

// 무동작 검사 (#26). 리스너는 최상위 동기 등록 — 알람이 꺼진 서비스 워커를 깨운다.
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === IDLE_ALARM) serial(idleCheck).catch(idleFail('알람 검사'));
});
// 브라우저를 다시 켜면 알람이 없을 수 있다(예상). 기록 중이면 다시 건다.
ready.then(() => { if (S.recording) return idleAlarmOn(); }).catch((e) => console.warn('[RBC] 무동작 알람', e));

chrome.tabs.onRemoved.addListener((tabId) => serial(async () => {
  const badged = S.skipTabs[tabId] !== undefined;          // 닫힌 탭의 아이콘 설정은 크롬이 같이 지운다 (#49)
  delete S.skipTabs[tabId];
  if (S.tabPage[tabId] === undefined) { if (badged) await saveState(); return; }
  delete S.tabPage[tabId];
  delete S.tabSeg[tabId];
  await saveState();
}));

// 콘솔 점검용: 서비스 워커 콘솔에서 await RBCBG.handle({ rbc: 'start' })
self.RBCBG = { handle, state: () => S, readLog, assemble };
