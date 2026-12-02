// logout-clear-check.js — 로그아웃하면 기록 정지 · 이 브라우저의 기록 지우기 시험 (#95 청크 3)
//   recorder-core/bg-core.js + service/bg-service · bg-sink · bg-auth 를 실제 background 순서로 가짜 chrome 위에 올린다.
//   1) 기록 중 로그아웃(팝업) · 웹 JIN_LOGOUT · 다른 회원 연결 → stop 기록 reason 'logout', 팝업 알림
//   2) 기록 안 할 때 로그아웃 → 아무 일 없음
//   3) clearLocal: 기록 중 거절 · 정지 뒤 'rec:' 키 · 보낼 상자 비움 · 팝업 숫자 0
// 돌리기: node tools/logout-clear-check.js   (실제 크롬 서비스 워커 동작은 서현 실측)
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
let fail = 0;
const ok = (c, msg) => { console.log(`${c ? 'OK  ' : 'FAIL'} ${msg}`); if (!c) fail++; };
const ev = () => ({ addListener() {}, removeListener() {} });
const extListeners = [];

function fakeStore(init) {
  const d = Object.assign({}, init);
  return { d,
    async get(k) { if (k == null) return Object.assign({}, d); const o = {}; for (const key of [].concat(k)) if (key in d) o[key] = d[key]; return o; },
    async set(o) { Object.assign(d, o); }, async remove(k) { for (const key of [].concat(k)) delete d[key]; } };
}

async function load(local) {
  const ctx = {
    console: { log() {}, warn() {}, error: console.error, info() {} }, setTimeout, clearTimeout, setInterval, clearInterval,
    AbortSignal, TextEncoder, crypto: require('crypto').webcrypto, URL, Date, JSON, Math, Promise,
    fetch: async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true,
      data: /members\/me/.test(url) ? { id: 9 } : /excluded/.test(url) ? { excludedUrls: [] } : /auth\/token/.test(url) ? { accessToken: 'a9', refreshToken: 'r9' } : {} }) }),
    importScripts() {},
    chrome: {
      storage: { local: fakeStore(local), session: fakeStore({}), onChanged: ev() },
      runtime: { onMessageExternal: { addListener: (f) => extListeners.push(f) }, onMessage: ev(), onInstalled: ev(), onStartup: ev(),
        getManifest: () => ({ version: '1.0.0' }), id: 'x' },
      tabs: { onActivated: ev(), onRemoved: ev(), onUpdated: ev(), query: async () => [], sendMessage: async () => null, get: async () => null },
      windows: { onFocusChanged: ev(), WINDOW_ID_NONE: -1, getLastFocused: async () => ({ id: 1, focused: true }) },
      alarms: { onAlarm: ev(), create() {}, clear: async () => true, get: async () => null },
      action: { setIcon: async () => {}, setBadgeText: async () => {}, setTitle: async () => {} },
      webNavigation: { onCommitted: ev(), onHistoryStateUpdated: ev() },
      idle: { onStateChanged: ev(), setDetectionInterval() {} },
      scripting: { executeScript: async () => [] },
    },
  };
  ctx.self = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  const bgjs = fs.readFileSync(path.join(ROOT, 'service/background.js'), 'utf8');
  const order = [...bgjs.matchAll(/['"]([^'"]+\.js)['"]/g)].map((m) => m[1]);
  for (const f of order) {
    const p = fs.existsSync(path.join(ROOT, 'service', f)) ? path.join(ROOT, 'service', f) : path.join(ROOT, 'recorder-core', f);
    vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: f });
  }
  vm.runInContext('this.__S = () => S; this.__h = handle; this.VERSION = VERSION;', ctx);
  await vm.runInContext('ready', ctx); await ctx.VERSION.ready;
  return { ctx, order };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const recs = (c) => Object.entries(c.ctx.chrome.storage.local.d).filter(([k]) => k.startsWith('rec:')).map(([, v]) => v);
const base = () => ({ auth: { accessToken: 'a', refreshToken: 'r', memberId: 7, at: 'x' }, notice: { v: 1, at: 'x' },
  excl: { memberId: 7, urls: [], at: 1, err: null } });

(async () => {
  let c = await load(base());
  console.log('  background 순서:', c.order.join(' → '));
  let r = await c.ctx.__h({ rbc: 'start' }, {});
  ok(c.ctx.__S().recording, `시작됨 (${r.rbc})`);
  await c.ctx.__h({ rbc: 'logout' }, {});
  await wait(100);
  ok(!c.ctx.__S().recording, '팝업 [로그아웃] → 기록 정지');
  const stop = recs(c).find((x) => x.k === 'stop');
  ok(stop && stop.reason === 'logout', `stop 기록 reason = ${stop && stop.reason}`);
  ok(/멈췄어요/.test(c.ctx.VERSION.status().loginNote || ''), `팝업 알림: ${c.ctx.VERSION.status().loginNote}`);

  extListeners.length = 0;
  c = await load(base());
  await c.ctx.__h({ rbc: 'start' }, {});
  const reply = await new Promise((res) => extListeners[0]({ type: 'JIN_LOGOUT' }, { origin: 'https://just-in-need-fe.vercel.app' }, res));
  await wait(100);
  ok(reply && reply.ok && !c.ctx.__S().recording, `웹 JIN_LOGOUT → 기록 정지 (${JSON.stringify(reply)})`);

  extListeners.length = 0;
  c = await load(base());
  await c.ctx.__h({ rbc: 'start' }, {});
  const rc = await new Promise((res) => extListeners[0]({ type: 'JIN_CONNECT', code: 'c' }, { origin: 'https://just-in-need-fe.vercel.app' }, res));
  await wait(100);
  ok(rc && rc.memberId === 9 && !c.ctx.__S().recording, `다른 회원(9) 연결 → 기록 정지 (${JSON.stringify(rc)})`);
  const st2 = recs(c).find((x) => x.k === 'stop');
  ok(st2 && st2.reason === 'logout', `계정 전환 stop reason = ${st2 && st2.reason}`);

  c = await load(base());
  await c.ctx.__h({ rbc: 'logout' }, {});
  await wait(100);
  ok(!recs(c).some((x) => x.k === 'stop') && !c.ctx.VERSION.status().loginNote, '기록 안 할 때 로그아웃 → stop 없음 · 알림 없음');

  // clearLocal
  c = await load(base());
  await c.ctx.__h({ rbc: 'start' }, {});
  r = await c.ctx.__h({ rbc: 'clearLocal' }, {});
  ok(r && r.ok === false && recs(c).length > 0, `기록 중 지우기 → 거절 (${r && r.why})`);
  await c.ctx.__h({ rbc: 'stop', reason: 'user' }, {});
  r = await c.ctx.__h({ rbc: 'clearLocal' }, {});
  ok(r && r.ok === false && /마지막 청크/.test(r.why || ''), `정지 직후(마지막 청크 만드는 중) 지우기 → 거절 (${r && r.why})`);
  for (let i = 0; i < 100; i++) { const s = await c.ctx.__h({ rbc: 'status' }, {}); if (!s.sink.cutting) break; await wait(100); }   // FINAL_WAIT_MS 5초
  r = await c.ctx.__h({ rbc: 'clearLocal' }, {});
  const st = await c.ctx.__h({ rbc: 'status' }, {});
  ok(r && r.ok, `정지 뒤 지우기 → ok (${JSON.stringify(r)})`);
  ok(recs(c).length === 0, `'rec:' 키 0개 (${recs(c).length})`);
  ok(!Object.keys(c.ctx.chrome.storage.local.d).some((k) => k.startsWith('out:')), "'out:' 보낼 상자 0개");
  ok(st.records === 0 && st.pages === 0, `팝업 숫자 0 (records ${st.records} · pages ${st.pages})`);
  ok(c.ctx.chrome.storage.local.d.notice && c.ctx.chrome.storage.local.d.auth, '로그인 · 안내 확인은 남음');

  console.log(fail ? `\n실패 ${fail}개` : '\n전부 통과');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
