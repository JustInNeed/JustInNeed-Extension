#!/usr/bin/env node
// 프레임 중계(#93)가 계획대로 도는지 확인한다. 브라우저 없이 node 만으로.
//   bg-core: 진짜 bg-core.js 를 가짜 chrome 위에 올리고 relay 메시지를 넣는다 —
//            명령은 최상위만 · 같은 탭 모든 프레임에, 답은 최상위에만, 허용 안 한 종류 · 탭 없음은 거절,
//            serial 줄이 막혀 있어도 중계는 바로 답한다.
//   6-frames: 진짜 6-frames.js 를 프레임마다 가짜 window 에 올리고, frames:out 을 가짜 background 로 이어
//            최상위 중복 실행 없음 · 하위 프레임 없으면 안 보냄 · 스캔 번호 · 선출 전 start 보관과 버림 ·
//            window message 를 더는 안 듣는지를 본다.
// 쓰는 법: node tools/frame-relay-check.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const BG_SRC = fs.readFileSync(path.join(ROOT, 'recorder-core', 'bg-core.js'), 'utf8');
const FR_SRC = fs.readFileSync(path.join(ROOT, 'recorder-core', 'content', '6-frames.js'), 'utf8');

let failed = 0;
function ok(cond, name) {
  console.log(`${cond ? '  통과' : '  실패'}  ${name}`);
  if (!cond) failed++;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// bg-core relay
// ---------------------------------------------------------------------------
async function checkBg() {
  console.log('[bg-core relay]');
  const sent = [];
  let onMsg = null;
  const noop = () => {};
  const ev = { addListener: noop };
  const chrome = {
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    alarms: { clear: async () => true, create: async () => {}, get: async () => null, onAlarm: ev },
    runtime: { onMessage: { addListener: (f) => { onMsg = f; } }, id: 'x' },
    tabs: { onActivated: ev, onRemoved: ev, query: async () => [],
      sendMessage: (tabId, msg, opt) => { sent.push({ tabId, msg, opt }); return Promise.resolve(); } },
    windows: { WINDOW_ID_NONE: -1, getLastFocused: async () => ({ focused: true }), onFocusChanged: ev },
    action: { setIcon: async () => {}, setTitle: async () => {} },
  };
  const ctx = vm.createContext({ self: {}, chrome, console, setTimeout, clearTimeout, crypto: require('crypto').webcrypto,
    VERSION: undefined, importScripts: noop });
  vm.runInContext(BG_SRC + '\n;globalThis.__serial = serial;', ctx);
  const call = (m, sender) => new Promise((res) => { onMsg(m, sender, res); });

  // serial 줄을 영영 막아 둔다 — 중계는 그래도 바로 답해야 한다
  ctx.__serial(() => new Promise(noop));

  const top = { tab: { id: 7 }, frameId: 0 };
  const sub = { tab: { id: 7 }, frameId: 3 };
  let r = await Promise.race([call({ rbc: 'relay', to: 'all', msg: { cmd: 'stop', id: 'a' } }, top), wait(200).then(() => 'timeout')]);
  ok(r && r.ok === true, 'serial 이 막혀 있어도 명령 중계가 바로 답한다');
  ok(sent.length === 1 && sent[0].tabId === 7 && !sent[0].opt && sent[0].msg.rbc === 'frames' && sent[0].msg.msg.cmd === 'stop',
    '명령 = 같은 탭 모든 프레임(frameId 지정 없음)');

  sent.length = 0;
  r = await call({ rbc: 'relay', to: 'all', msg: { cmd: 'stop', id: 'b' } }, sub);
  ok(r.ok === false && r.why === 'relay-not-top' && !sent.length, 'iframe 은 명령을 못 보낸다');
  r = await call({ rbc: 'relay', to: 'all', msg: { cmd: 'evil', id: 'c' } }, top);
  ok(r.ok === false && r.why === 'relay-cmd' && !sent.length, '허용 안 한 명령은 거절');
  r = await call({ rbc: 'relay', to: 'all', msg: { cmd: 'stop', id: 'd' } }, { frameId: 0 });
  ok(r.ok === false && r.why === 'relay-no-tab' && !sent.length, '탭이 없는 곳(팝업 등)은 거절');

  r = await call({ rbc: 'relay', to: 'top', msg: { res: 'stat', tag: 'q' } }, sub);
  ok(r.ok === true && sent.length === 1 && sent[0].opt && sent[0].opt.frameId === 0 && sent[0].msg.msg.tag === 'q',
    '답 = 최상위에만');
  sent.length = 0;
  chrome.tabs.sendMessage = () => Promise.reject(new Error('Could not establish connection'));
  r = await call({ rbc: 'relay', to: 'top', msg: { res: 'stat', tag: 'q' } }, sub);
  ok(r.ok === false && /relay-top: Could not establish/.test(r.why), '답을 최상위에 못 건네면 크롬 원문을 실어 거절');
  r = await call({ rbc: 'relay', to: 'all', msg: { cmd: 'stop', id: 'e' } }, top);
  ok(r.ok === true, '명령 배달 실패(받는 프레임 없음)는 정상으로 버림');
  chrome.tabs.sendMessage = (tabId, msg, opt) => { sent.push({ tabId, msg, opt }); return Promise.resolve(); };
  sent.length = 0;
  r = await call({ rbc: 'relay', to: 'top', msg: { res: 'evil' } }, sub);
  ok(r.ok === false && r.why === 'relay-res' && !sent.length, '허용 안 한 답은 거절');
  r = await call({ rbc: 'relay', to: 'x', msg: { cmd: 'stop' } }, top);
  ok(r.ok === false && r.why === 'relay-to', '방향이 이상하면 거절');
}

// ---------------------------------------------------------------------------
// 6-frames
// ---------------------------------------------------------------------------
function makeBus() {
  const map = new Map();
  return {
    on(e, f) { if (!map.has(e)) map.set(e, []); map.get(e).push(f); },
    emit(e, d) { for (const f of map.get(e) || []) f(d); },
  };
}

// 한 탭 = 프레임 여러 개 + 가짜 background
function makeTab(specs) {
  const frames = [];
  const listened = [];
  for (const s of specs) {
    const bus = makeBus();
    const log = [];
    const RBC = {
      CFG: { SCAN_RETRY_MAX: 0, SCAN_RETRY_MS: 10, SCAN_COLLECT_MS: 40 },
      bus, IS_TOP: s.top, TAG: s.tag, dup: false,
      recorder: { isRecording: () => false, query: () => null },
      stream: { rootInfo: () => null },
    };
    const win = {
      RBC,
      frames: { length: s.children },
      addEventListener: (type) => listened.push(type),
    };
    for (const e of ['cmd:scan', 'cmd:start', 'cmd:stop', 'primary:changed', 'frames:out', 'scan:done']) {
      bus.on(e, (d) => log.push([e, d]));
    }
    bus.on('cmd:scan', () => bus.emit('units:scanned', { count: s.units, chars: s.units * 100 }));
    vm.runInNewContext(FR_SRC, { window: win, document: { hidden: false, hasFocus: () => true, prerendering: !!s.pre },
      location: { href: 'https://x.test/' + s.tag }, setTimeout, clearTimeout, URL, console });
    frames.push({ spec: s, bus, log, RBC });
  }
  // 가짜 background: 다음 틱에 옮긴다(실제처럼 비동기)
  const relayed = [];
  for (const f of frames) {
    f.bus.on('frames:out', (d) => {
      relayed.push(d);
      setTimeout(() => {
        if (d.to === 'all') for (const g of frames) g.RBC.frames.receive(d.msg);
        else frames.find((g) => g.spec.top).RBC.frames.receive(d.msg);
      }, 1);
    });
  }
  return { frames, relayed, listened };
}

const count = (f, e) => f.log.filter((x) => x[0] === e).length;

async function checkFrames() {
  console.log('[6-frames]');

  // 미리 준비 중인 문서는 중계 안 함
  {
    const t0 = makeTab([{ top: true, tag: 'top00', children: 1, units: 5, pre: true }]);
    t0.frames[0].RBC.frames.doScan();
    await wait(80);
    ok(t0.relayed.length === 0 && t0.frames[0].RBC.frames.isPrimary(), '미리 준비 중인 문서는 중계 안 하고 최상위 혼자 선출');
  }

  // 하위 프레임 없는 글
  let t = makeTab([{ top: true, tag: 'top00', children: 0, units: 5 }]);
  t.frames[0].RBC.frames.doScan();
  await wait(80);
  ok(t.relayed.length === 0, '하위 프레임이 없으면 중계를 안 보낸다');
  ok(count(t.frames[0], 'cmd:scan') === 1 && t.frames[0].RBC.frames.isPrimary(), '최상위가 혼자 스캔 · primary');
  ok(!t.listened.includes('message'), 'window message 를 더는 듣지 않는다');

  // 블로그 PC 모양: 최상위 2 유닛 · 본문 iframe 10 유닛
  t = makeTab([{ top: true, tag: 'top00', children: 1, units: 2 }, { top: false, tag: 'ifr00', children: 0, units: 10 }]);
  const [top, ifr] = t.frames;
  top.RBC.frames.doScan();
  await wait(100);
  ok(count(top, 'cmd:scan') === 1, '최상위는 자기 scan 명령을 한 번만 실행(중계가 돌려줘도)');
  ok(count(ifr, 'cmd:scan') === 1, 'iframe 도 scan 을 한 번 받음');
  ok(!top.RBC.frames.isPrimary() && ifr.RBC.frames.isPrimary(), '본문 iframe 이 primary');
  ok(top.RBC.frames.primaryTag() === 'ifr00', '최상위가 고른 tag = iframe');

  // 앞 스캔 번호의 늦은 답은 후보에 안 들어간다
  top.RBC.frames.doScan();
  top.RBC.frames.receive({ res: 'scan', no: 1, tag: 'late0', units: 999, chars: 1 });
  await wait(100);
  ok(top.RBC.frames.primaryTag() === 'ifr00', '앞 스캔의 늦은 답(유닛 999)은 무시');

  // 선출 전 start 보관: start → primary(자기) → 시작
  t = makeTab([{ top: true, tag: 'top00', children: 1, units: 0 }, { top: false, tag: 'ifr00', children: 0, units: 10 }]);
  let f = t.frames[1];
  f.RBC.frames.receive({ cmd: 'start', id: 's1', sessionId: 'S' });
  ok(count(f, 'cmd:start') === 0, 'primary 를 모르는 iframe 은 start 를 바로 적용하지 않음');
  f.RBC.frames.receive({ cmd: 'primary', id: 'p1', tag: 'ifr00' });
  ok(count(f, 'cmd:start') === 1 && f.log.find((x) => x[0] === 'cmd:start')[1].sessionId === 'S', 'primary 를 받자 보관한 start 적용');

  // start → stop → primary: 시작하면 안 된다
  t = makeTab([{ top: true, tag: 'top00', children: 1, units: 0 }, { top: false, tag: 'ifr00', children: 0, units: 10 }]);
  f = t.frames[1];
  f.RBC.frames.receive({ cmd: 'start', id: 's1', sessionId: 'S' });
  f.RBC.frames.receive({ cmd: 'stop', id: 't1', reason: 'user' });
  f.RBC.frames.receive({ cmd: 'primary', id: 'p1', tag: 'ifr00' });
  ok(count(f, 'cmd:start') === 0, 'start → stop → primary 순서면 시작 안 함');

  // 세션 교체: 새 start 가 옛 것을 갈아 끼움
  t = makeTab([{ top: true, tag: 'top00', children: 1, units: 0 }, { top: false, tag: 'ifr00', children: 0, units: 10 }]);
  f = t.frames[1];
  f.RBC.frames.receive({ cmd: 'start', id: 's1', sessionId: 'OLD' });
  f.RBC.frames.receive({ cmd: 'start', id: 's2', sessionId: 'NEW' });
  f.RBC.frames.receive({ cmd: 'primary', id: 'p1', tag: 'ifr00' });
  const starts = f.log.filter((x) => x[0] === 'cmd:start');
  ok(starts.length === 1 && starts[0][1].sessionId === 'NEW', '새 start 만 적용(세션 교체)');

  // 다른 프레임이 primary 면 보관분 버림
  t = makeTab([{ top: true, tag: 'top00', children: 1, units: 0 }, { top: false, tag: 'ifr00', children: 0, units: 10 }]);
  f = t.frames[1];
  f.RBC.frames.receive({ cmd: 'start', id: 's1', sessionId: 'S' });
  f.RBC.frames.receive({ cmd: 'primary', id: 'p1', tag: 'other' });
  f.RBC.frames.receive({ cmd: 'primary', id: 'p2', tag: 'ifr00' });
  ok(count(f, 'cmd:start') === 0, '다른 프레임이 뽑히면 보관분 버림(뒤에 뽑혀도 옛 start 안 씀)');

  // 같은 명령 id 두 번
  f.RBC.frames.receive({ cmd: 'stop', id: 'dup', reason: 'user' });
  f.RBC.frames.receive({ cmd: 'stop', id: 'dup', reason: 'user' });
  ok(count(f, 'cmd:stop') === 1, '같은 id 명령은 한 번만');
  f.RBC.frames.receive({ cmd: 'stop', reason: 'user' });
  ok(count(f, 'cmd:stop') === 1, 'id 없는 명령은 버림');

  // iframe stat 중계 줄이기
  t = makeTab([{ top: true, tag: 'top00', children: 1, units: 0 }, { top: false, tag: 'ifr00', children: 0, units: 10 }]);
  f = t.frames[1];
  const got = [];
  t.frames[0].bus.on('stat', (s) => got.push(s));
  const st = (n, extra) => f.bus.emit('stat', Object.assign({ res: 'stat', tag: 'ifr00', recording: true, settling: null,
    units: 10, isPrimary: true, samples: n }, extra || {}));
  st(1); st(2); st(3); st(4);
  await wait(30);
  ok(got.length === 1 && got[0].samples === 1, '상태가 같으면 첫 값만 바로 보냄');
  await wait(1100);
  ok(got.length === 2 && got[1].samples === 4, '1초 뒤 최신 값 하나만 보냄');
  st(5);
  st(6, { recording: false });
  await wait(30);
  ok(got.length === 3 && got[2].samples === 6 && got[2].recording === false, '상태가 바뀌면 바로 보냄');
  await wait(1100);
  ok(got.length === 3, '들고 있던 옛 값(5)은 상태 바뀔 때 버려 나중에 덮지 않음');
}

(async () => {
  await checkBg();
  await checkFrames();
  console.log(failed ? `실패 ${failed}개` : '전부 통과');
  process.exit(failed ? 1 : 0);
})();
