// excl-gate-check.js — 시작 전에 수집 제외 목록 확인 시험 (#95 청크 2)
//   service/bg-service.js + bg-auth.js 를 가짜 chrome · 가짜 서버 위에 올려, 시작 허락(gate)이
//   저장본 있음 → 바로 허락 / 저장본 없음 + 받기 성공 → 허락 / 저장본 없음 + 실패 → 'no-excl' + 원문 인지 본다.
//   gate 는 엔진 serial 안에서 불리므로, 같은 줄 안에서 불러도 끝나는지(서로 막힘 없음)도 본다.
// 돌리기: node tools/excl-gate-check.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
let fail = 0;
const ok = (c, msg) => { console.log(`${c ? 'OK  ' : 'FAIL'} ${msg}`); if (!c) fail++; };
const ev = () => ({ addListener() {} });
function fakeStore(init) {
  const d = Object.assign({}, init);
  return { d,
    async get(k) { const o = {}; for (const key of [].concat(k)) if (key in d) o[key] = d[key]; return o; },
    async set(o) { Object.assign(d, o); }, async remove(k) { for (const key of [].concat(k)) delete d[key]; } };
}

// server: 'ok' = 목록 응답 · 'fail' = 닿지 못함 · 'hang' = 답 없음
async function load(local, server, { recording = false } = {}) {
  const resp = { success: true, data: { excludedUrls: [{ url: 'example.com', isExcluded: true }, { url: 'off.com', isExcluded: false }] } };
  let chain = Promise.resolve();
  const ctx = {
    console: { log() {}, warn() {}, error: console.error }, setTimeout, clearTimeout, AbortSignal,
    fetch: async (url) => {
      if (server === 'fail') throw new Error('net down');
      if (server === 'hang') return new Promise(() => {});
      return { ok: true, status: 200, text: async () => JSON.stringify(/members\/me/.test(url) ? { success: true, data: { id: 7 } } : resp) };
    },
    VERSION: {}, handlers: {}, S: { recording, sessionId: 's1' }, ready: Promise.resolve(), handle: async () => ({}),
    broadcast: async () => {}, sessionMsg: () => ({}),
    chrome: {
      storage: { local: fakeStore(local), session: fakeStore({}), onChanged: ev() },
      runtime: { onMessageExternal: ev(), onMessage: ev(), getManifest: () => ({ version: '0' }) },
      tabs: { onActivated: ev(), onRemoved: ev(), onUpdated: ev() }, windows: Object.assign(ev(), { onFocusChanged: ev(), WINDOW_ID_NONE: -1 }), action: {},
    },
  };
  ctx.serial = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  ctx.windows = ctx.chrome.windows;
  ctx.chrome.windows.onFocusChanged = ev();
  vm.createContext(ctx);
  for (const f of ['service/bg-service.js', 'service/bg-auth.js']) vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
  vm.runInContext('this.__X = () => X;', ctx);
  await ctx.VERSION.ready;
  return ctx;
}
const login = (m) => ({ auth: { accessToken: 'a', refreshToken: 'r', memberId: m, at: 'x' }, notice: { v: 1, at: 'x' } });
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r('TIMEOUT'), ms))]);

(async () => {
  let c = await load(login(7), 'ok');
  let g = await within(c.serial(() => c.VERSION.gate()), 3000);   // 엔진처럼 serial 안에서
  ok(g === null, `저장본 없음 + 받기 성공 → 허락 (${g})`);
  ok(JSON.stringify(c.__X().urls) === '["example.com"]' && c.__X().memberId === 7, '받은 목록이 이 회원 것으로 저장 (isExcluded 만)');
  ok(c.VERSION.skipRules().length === 1, '허락 직후 skipRules 에 그 규칙이 있음 — 첫 탭부터 적용');

  c = await load(login(7), 'fail');
  g = await within(c.serial(() => c.VERSION.gate()), 3000);
  ok(g === 'no-excl', `저장본 없음 + 받기 실패 → no-excl (${g})`);
  ok(/수집 제외/.test(c.VERSION.status().excl.gateErr || ''), `status.excl.gateErr 원문: ${c.VERSION.status().excl.gateErr}`);

  c = await load(Object.assign(login(7), { excl: { memberId: 7, urls: ['saved.com'], at: 1, err: null } }), 'fail');
  g = await within(c.serial(() => c.VERSION.gate()), 3000);
  ok(g === null, `이 회원 저장본 있음 + 받기 실패 → 저장본으로 허락 (${g})`);
  ok(c.VERSION.skipRules()[0] && c.VERSION.skipRules()[0].url === 'saved.com', '저장본 규칙이 그대로 쓰임');

  c = await load(Object.assign(login(7), { excl: { memberId: 3, urls: ['other.com'], at: 1, err: null } }), 'fail');
  g = await within(c.serial(() => c.VERSION.gate()), 3000);
  ok(g === 'no-excl', `다른 회원 저장본만 있음 + 실패 → no-excl (${g})`);

  c = await load(login(7), 'hang');
  const t0 = Date.now();
  g = await within(c.serial(() => c.VERSION.gate()), 15000);
  ok(g === 'no-excl' && Date.now() - t0 >= 9900, `서버가 답 없음 → 10초 뒤 no-excl (${g}, ${Date.now() - t0}ms)`);
  ok(/10초/.test(c.VERSION.status().excl.gateErr || ''), `원문: ${c.VERSION.status().excl.gateErr}`);

  c = await load({ notice: { v: 1, at: 'x' } }, 'fail');
  ok(await c.VERSION.gate() === 'no-login', '로그인 안 했으면 no-login (목록 안 봄)');

  console.log(fail ? `\n실패 ${fail}개` : '\n전부 통과');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
