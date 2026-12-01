// notice-check.js — 첫 기록 전 수집 안내 시험 (#95)
//   1) service/bg-auth.js 를 가짜 chrome 위에 올려 gate 가 안내 확인 전 'no-notice', 확인 뒤 null 인지 본다
//   2) service/popup.html + popup.js 를 jsdom 에 올려 [기록 시작] → 안내 카드 → [확인하고 기록 시작] = noticeOk → start 순서인지 본다
// 돌리기: node tools/notice-check.js   (레이아웃 · 실제 크롬 동작은 확인 못 함 — 서현 실측)
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
let fail = 0;
const ok = (c, msg) => { console.log(`${c ? 'OK  ' : 'FAIL'} ${msg}`); if (!c) fail++; };

function fakeStore(init) {
  const d = Object.assign({}, init);
  return {
    d,
    async get(k) { const out = {}; for (const key of [].concat(k)) if (key in d) out[key] = d[key]; return out; },
    async set(o) { Object.assign(d, o); },
    async remove(k) { for (const key of [].concat(k)) delete d[key]; },
  };
}
const ev = () => ({ addListener() {} });

let ext = null;   // 웹 메시지 받는 곳 (onMessageExternal)
async function bgGate(local) {
  const ctx = {
    console, setTimeout, clearTimeout, AbortSignal, fetch: async () => { throw new Error('no net'); },
    VERSION: {}, handlers: {}, S: { recording: false }, ready: Promise.resolve(), handle: async () => ({}),
    exclGate: async () => null, exclState: () => ({ gateErr: null }),   // bg-service 몫은 excl-gate-check.js 에서
    chrome: {
      storage: { local: fakeStore(local), session: fakeStore({}), onChanged: ev() },
      runtime: { onMessageExternal: { addListener: (f) => { ext = f; } }, onMessage: ev(), getManifest: () => ({ version: '0' }) },
      tabs: { onRemoved: ev(), onUpdated: ev(), onActivated: ev() }, windows: ev(), action: {},
    },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'service/bg-auth.js'), 'utf8') + '\n;this.__A = () => A;', ctx);
  await ctx.VERSION.ready;
  return ctx;
}

async function popup(status) {
  const html = fs.readFileSync(path.join(ROOT, 'service/popup.html'), 'utf8').replace(/<script src="popup.js"><\/script>/, '');
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  const sent = [];
  const st = JSON.parse(JSON.stringify(status));
  dom.window.chrome = {
    runtime: { async sendMessage(m) {
      sent.push(m.rbc);
      if (m.rbc === 'status') return st;
      if (m.rbc === 'noticeOk') { st.notice = { ok: true, at: new Date().toISOString(), v: 1 }; return { ok: true }; }
      if (m.rbc === 'start') return st.notice.ok ? { ok: true } : { ok: false, why: 'no-notice' };
      return { ok: true };
    } },
    tabs: { query: async () => [{ id: 1 }], sendMessage: async () => ({ ok: true, recording: true }), create: async () => ({}) },
    storage: { local: fakeStore({}) },
  };
  dom.window.close = () => {};
  dom.window.eval(fs.readFileSync(path.join(ROOT, 'service/popup.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 50));
  return { dom, $: (id) => dom.window.document.getElementById(id), sent };
}
const tick = () => new Promise((r) => setTimeout(r, 30));

(async () => {
  // 1) background gate
  const login = { auth: { accessToken: 'a', refreshToken: 'r', memberId: 7, at: 'x' } };
  let c = await bgGate(Object.assign({}, login));
  ok(await c.VERSION.gate() === 'no-notice', 'gate: 로그인했고 안내 확인 전 → no-notice');
  ok(c.VERSION.status().notice.ok === false, 'status.notice.ok = false');
  await c.handlers.noticeOk();
  ok(await c.VERSION.gate() === null, 'gate: noticeOk 뒤 → 허락');
  ok(c.chrome.storage.local.d.notice && c.chrome.storage.local.d.notice.v === 1, "'notice' 키에 { v: 1, at } 저장");
  // 웹 JIN_STATUS · JIN_NOTICE_OK (#95 청크 5)
  c = await bgGate(Object.assign({}, login));
  const webAsk = (m) => new Promise((res) => ext(m, { origin: 'https://just-in-need-fe.vercel.app' }, res));
  let wr = await webAsk({ type: 'JIN_STATUS' });
  ok(wr.notice === false, `웹 JIN_STATUS.notice = false (${JSON.stringify(wr)})`);
  wr = await webAsk({ type: 'JIN_NOTICE_OK' });
  ok(wr.ok && (await c.VERSION.gate()) === null, `웹 JIN_NOTICE_OK → 허락 (${JSON.stringify(wr)})`);
  ok((await webAsk({ type: 'JIN_STATUS' })).notice === true, '그 뒤 JIN_STATUS.notice = true');
  const bad = await new Promise((res) => ext({ type: 'JIN_NOTICE_OK' }, { origin: 'https://evil.example' }, res));
  ok(bad && bad.ok === false, `다른 출처의 JIN_NOTICE_OK 는 거절 (${bad && bad.why})`);
  c = await bgGate(Object.assign({ notice: { v: 1, at: '2026-12-01T00:00:00Z' } }, login));
  ok(await c.VERSION.gate() === null, 'gate: 저장된 확인이 있으면 서비스 워커가 깨도 허락');
  c = await bgGate(Object.assign({ notice: { v: 0, at: '2026-12-01T00:00:00Z' } }, login));
  ok(await c.VERSION.gate() === 'no-notice', 'gate: 옛 판(v 다름) 확인은 다시 확인');
  c = await bgGate({ notice: { v: 1, at: 'x' } });
  ok(await c.VERSION.gate() === 'no-login', 'gate: 로그인 안 했으면 no-login 이 먼저');

  // 2) 팝업
  const base = { ok: true, recording: false, login: { memberId: 7 }, sink: null, privacy: 'https://x/privacy', web: 'https://x/sessions',
    notice: { ok: false, at: null, v: 1 }, records: 0 };
  let p = await popup(base);
  ok(p.$('v-notice').hidden && !p.$('v-main').hidden, '팝업: 처음엔 기록 화면');
  ok(/아직 확인하지/.test(p.$('notice-at').textContent), '팝업: "수집 안내를 아직 확인하지 않았어요" 줄');
  p.$('btn-rec').dispatchEvent(new p.dom.window.Event('click')); await tick();
  ok(!p.$('v-notice').hidden && p.$('v-main').hidden, '팝업: [기록 시작] → 안내 카드');
  ok(!p.sent.includes('start'), '팝업: 카드만 열고 start 는 아직 안 보냄');
  ok(!p.$('btn-notice-ok').hidden, '팝업: [확인하고 기록 시작] 보임');
  p.$('btn-notice-cancel').dispatchEvent(new p.dom.window.Event('click')); await tick();
  ok(p.$('v-notice').hidden && !p.$('v-main').hidden, '팝업: [닫기] → 기록 화면, 시작 안 함');
  p.$('btn-rec').dispatchEvent(new p.dom.window.Event('click')); await tick();
  p.$('btn-notice-ok').dispatchEvent(new p.dom.window.Event('click')); await tick();
  const i = p.sent.indexOf('noticeOk');
  ok(i >= 0 && p.sent.indexOf('start') > i, `팝업: noticeOk → start 순서 (${p.sent.filter((s) => s !== 'status' && s !== 'whoami').join(' → ')})`);
  ok(/본문 준비 중/.test(p.$('state').textContent), '팝업: 시작 뒤 "본문 준비 중…"');

  p = await popup(Object.assign({}, base, { notice: { ok: true, at: '2026-12-01T05:00:00Z', v: 1 } }));
  ok(/확인함/.test(p.$('notice-at').textContent), '팝업: 확인했으면 "수집 안내 확인함 · 날짜"');
  p.$('btn-rec').dispatchEvent(new p.dom.window.Event('click')); await tick();
  ok(p.sent.includes('start') && p.$('v-notice').hidden, '팝업: 확인했으면 [기록 시작] = 바로 start');
  p = await popup(Object.assign({}, base, { notice: { ok: true, at: '2026-12-01T05:00:00Z', v: 1 } }));
  p.$('btn-notice-view').dispatchEvent(new p.dom.window.Event('click')); await tick();
  ok(!p.$('v-notice').hidden && p.$('btn-notice-ok').hidden, '팝업: [수집 안내 보기] → 카드, 시작 버튼 없이 [닫기]만');

  console.log(fail ? `\n실패 ${fail}개` : '\n전부 통과');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
