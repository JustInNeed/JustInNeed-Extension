#!/usr/bin/env node
// 프레임 중계(#93)가 계획대로 도는지 확인한다. 브라우저 없이 node 만으로.
//   bg-core: 진짜 bg-core.js 를 가짜 chrome 위에 올리고 relay 메시지를 넣는다 —
//            명령은 최상위만 · 같은 탭 모든 프레임에, 답은 최상위에만, 허용 안 한 종류 · 탭 없음은 거절,
//            serial 줄이 막혀 있어도 중계는 바로 답한다.
//   6-frames: 진짜 6-frames.js 를 프레임마다 가짜 window 에 올리고, frames:out 을 가짜 background 로 이어
//            최상위 중복 실행 없음 · 하위 프레임 없으면 안 보냄 · 스캔 번호 · 선출 전 start 보관과 버림 ·
//            window message 로 온 명령은 안 받는지를 본다.
//   본문 뽑기 비교: 확장이 없는 프레임(about:blank 등)이 낀 프레임 나무를 무작위로 만들어 #93 전 코드(aa3ec8f, git show)와
//            지금 코드를 똑같이 돌리고, 최상위가 고른 primary 와 scan 을 받은 프레임이 같은지 본다(배달 순서 · 지연도 무작위).
// 쓰는 법: node tools/frame-relay-check.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const BG_SRC = fs.readFileSync(path.join(ROOT, 'recorder-core', 'bg-core.js'), 'utf8');
const FR_SRC = fs.readFileSync(path.join(ROOT, 'recorder-core', 'content', '6-frames.js'), 'utf8');
// #93 전 6-frames(window.postMessage 로 프레임마다 다시 전달) — 본문 뽑기 결과를 이것과 비교한다
const OLD_COMMIT = 'aa3ec8f';
const FR_OLD = require('child_process').execSync(`git show ${OLD_COMMIT}:recorder-core/content/6-frames.js`, { cwd: ROOT, encoding: 'utf8' });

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

// 한 탭 = 프레임 나무 + 가짜 background.
//   spec: { tag, parent(최상위는 없음), script(false = 확장 없는 about:blank 등), units, how(루트 판정), pre(미리 준비 중) }
//   opt.old = #93 전 코드(postMessage 사슬). opt.delay(kind) = 배달 지연(ms) — kind 'post'(postMessage) · 'all'(명령 중계) · 'top'(답 중계).
//   opt.collect = 선출 마감(SCAN_COLLECT_MS). opt.clock = 가짜 시계(fakeClock) — 주면 타이머 · Date 를 그걸로.
function makeTab(specs, opt) {
  opt = opt || {};
  const delay = opt.delay || (() => 1);
  const clock = opt.clock;
  const setT = clock ? clock.setTimeout : setTimeout;
  const src = opt.old ? FR_OLD : FR_SRC;
  const nodes = specs.map((s) => ({ spec: s, listeners: [], kids: [] }));
  specs.forEach((s, i) => { if (s.parent != null) nodes[s.parent].kids.push(nodes[i]); });
  // postMessage: 받는 프레임의 리스너에 { data, source = 보낸 프레임 } 으로. 확장 없는 프레임은 리스너가 없다.
  const deliver = (to, data, from) => setT(() => { for (const l of to.listeners) l({ data, source: from }); }, delay('post'));
  const frames = [];
  const listened = [];
  nodes.forEach((n, i) => {
    const s = n.spec;
    if (s.script === false) return;
    const bus = makeBus();
    const log = [];
    const RBC = {
      CFG: { SCAN_RETRY_MAX: opt.retry || 0, SCAN_RETRY_MS: 10, SCAN_COLLECT_MS: opt.collect || 80 },
      bus, IS_TOP: s.parent == null, TAG: s.tag, dup: false,
      recorder: { isRecording: () => false, query: () => null },
      stream: { rootInfo: () => (s.how ? { how: s.how } : null) },
    };
    const win = {
      RBC,
      parent: s.parent == null ? n : nodes[s.parent],
      top: { postMessage: (d) => deliver(nodes[0], d, n) },
      frames: n.kids.map((k) => ({ postMessage: (d) => deliver(k, d, n) })),
      addEventListener: (type, fn) => { listened.push(type); if (type === 'message') n.listeners.push(fn); },
    };
    for (const e of ['cmd:scan', 'cmd:start', 'cmd:stop', 'primary:changed', 'frames:out', 'scan:done']) {
      bus.on(e, (d) => log.push([e, d]));
    }
    for (const e of ['scan:late']) bus.on(e, (d) => log.push([e, d]));
    bus.on('cmd:scan', () => bus.emit('units:scanned', { count: s.units || 0, chars: (s.units || 0) * 100 + i }));
    vm.runInNewContext(src, { window: win, document: { hidden: false, hasFocus: () => true, prerendering: !!s.pre },
      location: { href: 'https://x.test/' + s.tag }, URL, Blob: function () {}, console,
      setTimeout: setT, clearTimeout: clock ? clock.clearTimeout : clearTimeout, Date: clock ? clock.Date : Date });
    frames.push({ spec: s, node: n, bus, log, RBC });
  });
  // 가짜 background: 명령은 확장이 있는 모든 프레임에, 답은 최상위에 (지연 무작위 가능)
  const relayed = [];
  const topF = frames.find((g) => g.spec.parent == null);
  for (const f of frames) {
    f.bus.on('frames:out', (d) => {
      relayed.push(d);
      if (d.to === 'all') for (const g of frames) setT(() => g.RBC.frames.receive(d.msg), delay('all'));
      else setT(() => topF.RBC.frames.receive(d.msg), delay('top'));
    });
  }
  // 부모가 보낸 "연결됨" 표시를 바로 넣는다(직접 시험용)
  const reach = (f) => { for (const l of f.node.listeners) l({ data: { __rbcReach: 1 }, source: nodes[f.spec.parent] }); };
  const fromParent = (f, data) => { for (const l of f.node.listeners) l({ data, source: nodes[f.spec.parent] }); };
  return { frames, relayed, listened, reach, fromParent, top: topF };
}

const count = (f, e) => f.log.filter((x) => x[0] === e).length;
const two = (topUnits, ifrUnits) => [{ tag: 'top00', units: topUnits }, { tag: 'ifr00', parent: 0, units: ifrUnits }];

async function checkFrames() {
  console.log('[6-frames]');

  // 미리 준비 중인 문서는 중계 안 함
  {
    const t0 = makeTab([{ tag: 'top00', units: 5, pre: true }, { tag: 'ifr00', parent: 0, units: 9 }]);
    t0.top.RBC.frames.doScan();
    await wait(150);
    ok(t0.relayed.length === 0 && t0.top.RBC.frames.isPrimary(), '미리 준비 중인 문서는 중계 안 하고 최상위 혼자 선출');
  }

  // 하위 프레임 없는 글
  let t = makeTab([{ tag: 'top00', units: 5 }]);
  t.top.RBC.frames.doScan();
  await wait(150);
  ok(t.relayed.length === 0, '하위 프레임이 없으면 중계를 안 보낸다');
  ok(count(t.top, 'cmd:scan') === 1 && t.top.RBC.frames.isPrimary(), '최상위가 혼자 스캔 · primary');

  // 블로그 PC 모양: 최상위 2 유닛 · 본문 iframe 10 유닛
  t = makeTab(two(2, 10));
  const [top, ifr] = t.frames;
  top.RBC.frames.doScan();
  await wait(150);
  ok(count(top, 'cmd:scan') === 1, '최상위는 자기 scan 명령을 한 번만 실행(중계가 돌려줘도)');
  ok(count(ifr, 'cmd:scan') === 1, 'iframe 도 scan 을 한 번 받음');
  ok(!top.RBC.frames.isPrimary() && ifr.RBC.frames.isPrimary(), '본문 iframe 이 primary');
  ok(top.RBC.frames.primaryTag() === 'ifr00', '최상위가 고른 tag = iframe');

  // 앞 스캔 번호의 늦은 답은 후보에 안 들어간다
  top.RBC.frames.doScan();
  top.RBC.frames.receive({ res: 'scan', no: 1, tag: 'late0', units: 999, chars: 1 });
  await wait(150);
  ok(top.RBC.frames.primaryTag() === 'ifr00', '앞 스캔의 늦은 답(유닛 999)은 무시');

  // window message 로 온 명령은 안 받는다 (진짜 부모가 보내도)
  t = makeTab(two(0, 10));
  let f = t.frames[1];
  t.reach(f);
  t.fromParent(f, { __rbc: 1, cmd: 'stop', id: 'w1', reason: 'user' });
  t.fromParent(f, { __rbc: 1, cmd: 'primary', id: 'w2', tag: 'evil' });
  ok(count(f, 'cmd:stop') === 0 && count(f, 'primary:changed') === 0, 'window message 로 흉내 낸 명령은 무시');

  // 연결 표시 전에 온 명령은 들고 있다가 표시가 오면 순서대로
  t = makeTab(two(0, 10));
  f = t.frames[1];
  f.RBC.frames.receive({ cmd: 'primary', id: 'p1', tag: 'ifr00' });
  f.RBC.frames.receive({ cmd: 'start', id: 's1', sessionId: 'S' });
  ok(count(f, 'primary:changed') === 0, '연결 표시 전 명령은 바로 적용하지 않음');
  t.reach(f);
  ok(count(f, 'primary:changed') === 1 && count(f, 'cmd:start') === 1, '표시가 오면 받은 순서대로 적용');
  t = makeTab(two(0, 10));
  f = t.frames[1];
  f.RBC.frames.receive({ cmd: 'stop', id: 'x1', reason: 'user' });
  ok(count(f, 'cmd:stop') === 0, '표시가 끝내 안 오면 명령을 안 받음(예전에 못 받던 프레임)');

  // 선출 전 start 보관: start → primary(자기) → 시작
  t = makeTab(two(0, 10));
  f = t.frames[1];
  t.reach(f);
  f.RBC.frames.receive({ cmd: 'start', id: 's1', sessionId: 'S' });
  ok(count(f, 'cmd:start') === 0, 'primary 를 모르는 iframe 은 start 를 바로 적용하지 않음');
  f.RBC.frames.receive({ cmd: 'primary', id: 'p1', tag: 'ifr00' });
  ok(count(f, 'cmd:start') === 1 && f.log.find((x) => x[0] === 'cmd:start')[1].sessionId === 'S', 'primary 를 받자 보관한 start 적용');

  // start → stop → primary: 시작하면 안 된다
  t = makeTab(two(0, 10));
  f = t.frames[1];
  t.reach(f);
  f.RBC.frames.receive({ cmd: 'start', id: 's1', sessionId: 'S' });
  f.RBC.frames.receive({ cmd: 'stop', id: 't1', reason: 'user' });
  f.RBC.frames.receive({ cmd: 'primary', id: 'p1', tag: 'ifr00' });
  ok(count(f, 'cmd:start') === 0, 'start → stop → primary 순서면 시작 안 함');

  // 세션 교체: 새 start 가 옛 것을 갈아 끼움
  t = makeTab(two(0, 10));
  f = t.frames[1];
  t.reach(f);
  f.RBC.frames.receive({ cmd: 'start', id: 's1', sessionId: 'OLD' });
  f.RBC.frames.receive({ cmd: 'start', id: 's2', sessionId: 'NEW' });
  f.RBC.frames.receive({ cmd: 'primary', id: 'p1', tag: 'ifr00' });
  const starts = f.log.filter((x) => x[0] === 'cmd:start');
  ok(starts.length === 1 && starts[0][1].sessionId === 'NEW', '새 start 만 적용(세션 교체)');

  // 다른 프레임이 primary 면 보관분 버림
  t = makeTab(two(0, 10));
  f = t.frames[1];
  t.reach(f);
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
  t = makeTab(two(0, 10));
  f = t.frames[1];
  t.reach(f);
  const got = [];
  t.top.bus.on('stat', (s) => got.push(s));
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
  t = makeTab([{ tag: 'top00', units: 0 }, { tag: 'blank', parent: 0, script: false }, { tag: 'ad000', parent: 1, units: 9 }]);
  const got2 = [];
  t.top.bus.on('stat', (s) => got2.push(s));
  t.frames[1].bus.emit('stat', { res: 'stat', tag: 'ad000', recording: false, units: 9 });
  await wait(30);
  ok(got2.length === 0, '확장 없는 프레임 아래 프레임은 stat 도 안 보냄');
}

// ---------------------------------------------------------------------------
// 본문 뽑기: #93 전 코드와 같은 프레임을 고르는가
// ---------------------------------------------------------------------------
// 예전 코드와 비교할 때는 마감을 넉넉히(400ms) — 컴퓨터가 느려 타이머가 밀린 가짜 차이를 빼고 "어느 창이 후보인가"만 비교한다.
//   마감 경계 자체는 아래 checkDeadline 이 가짜 시계로 본다.
async function elect(specs, old, delay) {
  const t = makeTab(specs, { old, delay, collect: 400 });
  t.top.RBC.frames.doScan();
  await wait(600);
  return {
    pick: t.top.RBC.frames.primaryTag(),
    scanned: t.frames.filter((g) => count(g, 'cmd:scan') > 0).map((g) => g.spec.tag).sort().join(','),
    primaries: t.frames.filter((g) => g.RBC.frames.isPrimary()).map((g) => g.spec.tag).sort().join(','),
  };
}

async function checkElection() {
  console.log('[본문 뽑기 — #93 전 코드(aa3ec8f)와 비교]');
  const HOWS = ['semantic', 'site', 'body', 'fallback', null];
  // 검토에서 나온 세 경우
  const fixed = [
    ['바깥 본문 · 빈 창 안 글 많은 광고', [{ tag: 'top00', units: 5, how: 'body' },
      { tag: 'blank', parent: 0, script: false }, { tag: 'ad000', parent: 1, units: 20, how: 'fallback' }]],
    ['본문 iframe · 빈 창 안 글 많은 광고', [{ tag: 'top00', units: 1, how: 'body' }, { tag: 'main0', parent: 0, units: 10, how: 'semantic' },
      { tag: 'blank', parent: 0, script: false }, { tag: 'ad000', parent: 2, units: 30, how: 'fallback' }]],
    ['바깥 semantic · 빈 창 안 광고 fallback', [{ tag: 'top00', units: 5, how: 'semantic' },
      { tag: 'blank', parent: 0, script: false }, { tag: 'ad000', parent: 1, units: 20, how: 'fallback' }]],
  ];
  for (const [name, specs] of fixed) {
    const a = await elect(specs, true);
    const b = await elect(specs, false);
    ok(a.pick === b.pick && a.scanned === b.scanned, `${name}: 예전 ${a.pick} · 지금 ${b.pick}`);
  }
  // 무작위 나무 (지연 · 배달 순서도 무작위)
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const N = 120;
  let same = 0;
  const bad = [];
  const jobs = [];
  for (let k = 0; k < N; k++) {
    const n = 2 + Math.floor(rnd() * 6);
    const specs = [{ tag: 't' + k + '_0', units: Math.floor(rnd() * 12), how: HOWS[Math.floor(rnd() * HOWS.length)] }];
    for (let i = 1; i < n; i++) {
      specs.push({ tag: 't' + k + '_' + i, parent: Math.floor(rnd() * i), script: rnd() > 0.3,
        units: Math.floor(rnd() * 30), how: HOWS[Math.floor(rnd() * HOWS.length)] });
    }
    const d = () => Math.floor(rnd() * 6);
    jobs.push(() => Promise.all([elect(specs, true, d), elect(specs, false, d)]).then(([a, b]) => {
      if (a.pick === b.pick && a.scanned === b.scanned && a.primaries === b.primaries) same++;
      else bad.push({ specs, a, b });
    }));
  }
  // 20개씩 (탭 40개 동시) — 마감이 넉넉해 느린 컴퓨터에서도 밀리지 않는다
  for (let i = 0; i < jobs.length; i += 20) await Promise.all(jobs.slice(i, i + 20).map((j) => j()));
  ok(same === N, `무작위 프레임 나무 ${N}개: 고른 primary · scan 받은 프레임 · primary 라고 아는 프레임이 예전과 같음 (${same}/${N})`);
  for (const x of bad.slice(0, 3)) console.log('    다름:', JSON.stringify(x));
}

// ---------------------------------------------------------------------------
// 마감(SCAN_COLLECT_MS 400) 경계 — 가짜 시계라 컴퓨터 속도와 상관없이 같은 결과
// ---------------------------------------------------------------------------
function fakeClock() {
  let now = 1e6, seq = 0, q = [];
  const clock = {
    setTimeout: (fn, ms) => { q.push({ at: now + (ms || 0), fn, id: ++seq }); return seq; },
    clearTimeout: (id) => { q = q.filter((x) => x.id !== id); },
    Date: class extends Date { static now() { return now; } },
    run(until) {
      for (;;) {
        q.sort((a, b) => a.at - b.at || a.id - b.id);
        const x = q[0];
        if (!x || x.at > until) break;
        q.shift(); now = x.at; x.fn();
      }
      now = until;
    },
    now: () => now,
  };
  return clock;
}

function checkDeadline() {
  console.log('[마감 400ms 경계 — 가짜 시계]');
  // 바깥 창에도 유닛이 있다(3개, body) · 본문 iframe 10개(semantic). 본문 iframe 의 답이 at ms 에 최상위에 닿게 한다.
  const run = (at, topUnits, retry) => {
    const clock = fakeClock();
    const specs = [{ tag: 'top00', units: topUnits == null ? 3 : topUnits, how: 'body' }, { tag: 'main0', parent: 0, units: 10, how: 'semantic' }];
    const ats = [].concat(at);                        // 답 중계마다 차례로 (마지막 값을 계속)
    let n = 0;
    const t = makeTab(specs, { clock, collect: 400, retry,
      delay: (k) => (k === 'top' ? ats[Math.min(n++, ats.length - 1)] - 1 : 1) });
    const t0 = clock.now();
    t.top.RBC.frames.doScan();
    clock.run(t0 + 1000);
    return { pick: t.top.RBC.frames.primaryTag(), late: t.top.log.filter((x) => x[0] === 'scan:late').map((x) => x[1]),
      done: t.top.log.find((x) => x[0] === 'scan:done') };
  };
  const a = run(399);
  ok(a.pick === 'main0' && !a.late.length, '본문 iframe 답이 399ms 에 오면 본문 iframe 을 고름');
  const c = a.done && a.done[1].cands.find((x) => x.tag === 'main0');
  ok(c && c.ms === 399 && a.done[1].limit === 400, '패널용 후보에 도착 399ms · 마감 400ms 가 실림');
  const b = run(401);
  ok(b.pick === 'top00', '본문 iframe 답이 401ms 에 오면 바깥 창을 고름(마감 규칙 그대로)');
  ok(b.late.length === 1 && b.late[0].tag === 'main0' && b.late[0].ms === 401 && b.late[0].units === 10 && !b.late[0].replaced,
    '마감 뒤 답은 scan:late 로 알림(본문 iframe · 401ms · 유닛 10)');
  const e = run(400);
  ok(e.pick === 'top00' && e.late.length === 1 && e.late[0].ms === 400, '정확히 400ms 에 온 답은 마감 뒤로 침');
  // 바깥 창 유닛 0 → 첫 시도 빈손 → 재시도. 첫 시도 답은 401ms(늦음), 재시도 답은 10ms.
  const r = run([401, 10], 0, 2);   // 재시도 횟수 2 — 1 이면 doScan(true) 가 첫 재시도에서 바로 돌아간다(기존 동작, 안 고침)
  const done = r.done && r.done[1];
  ok(r.pick === 'main0' && done && done.no === 2, '첫 시도엔 늦고 재시도에서 본문 iframe 을 고름');
  ok(done && done.late.length === 1 && done.late[0].no === 1 && done.late[0].ms === 401,
    '재시도로 끝난 scan:done 에 첫 시도의 늦은 답(스캔 #1 · 401ms)이 실림 — 패널에 남음');
  // 스캔 #1 시작 10ms 뒤 새 스캔(자동) → #1 의 답(50ms)은 늦은 게 아니라 버려진 것
  {
    const clock = fakeClock();
    const t = makeTab([{ tag: 'top00', units: 3, how: 'body' }, { tag: 'main0', parent: 0, units: 10, how: 'semantic' }],
      { clock, collect: 400, retry: 2, delay: (k) => (k === 'top' ? 49 : 1) });
    const t0 = clock.now();
    t.top.RBC.frames.doScan();
    clock.run(t0 + 10);
    t.top.RBC.frames.doScan(true);
    clock.run(t0 + 1000);
    const late = t.top.log.filter((x) => x[0] === 'scan:late').map((x) => x[1]);
    ok(late.length === 1 && late[0].no === 1 && late[0].replaced === true && t.top.RBC.frames.primaryTag() === 'main0',
      '새 스캔이 시작돼 버린 답은 replaced(회색 "버려짐") · 새 스캔은 본문 iframe 을 고름');
  }
}

(async () => {
  await checkBg();
  await checkFrames();
  await checkElection();
  checkDeadline();
  console.log(failed ? `실패 ${failed}개` : '전부 통과');
  process.exit(failed ? 1 : 0);
})();
