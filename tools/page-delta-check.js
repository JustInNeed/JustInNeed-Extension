#!/usr/bin/env node
// page 기록에 바뀐 문단만 쓰기(#91)가 합친 결과를 바꾸지 않는지 확인한다.
//   진짜 recorder-core/bg-core.js 를 가짜 chrome 위에 올려 handle({rbc:'page'}) 로 전체 목록을 보내고,
//   로그를 assemble() 한 결과 == "저장에 성공한 page 기록마다 그때 전체 목록을 쓴 로그" 를 assemble() 한 결과 인지 본다.
//   무작위 시나리오: 끝에 붙기 · 마지막 문단 늘기 · 중간 삽입(order 밀림) · 사라짐(retired) · 되살아남 · 전체 재스캔(retired 비움)
//   · 다른 탭 구간 · 다른 글 · 저장 실패 · 서비스 워커 재시작(기억 잃음).
// 쓰는 법: node tools/page-delta-check.js [시나리오 수=300] [stream]
//   stream = ChatGPT 흉내(끝에 붙기 · 마지막 문단 늘기만, 사라짐 없음) — 크기가 얼마나 주는지 보려고
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'recorder-core', 'bg-core.js'), 'utf8');
const N = Number(process.argv[2]) || 300;
const STREAM = process.argv[3] === 'stream';

let seed = 1;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = (n) => Math.floor(rnd() * n);

// storage 는 서비스 워커가 재시작돼도 남는다 → 바깥에 둔다
function makeWorld() {
  const store = {};
  let failNext = false;
  const noop = () => {};
  const ev = { addListener: noop };
  const chrome = {
    storage: { local: {
      async get(k) {
        if (k == null) return JSON.parse(JSON.stringify(store));
        const ks = Array.isArray(k) ? k : [k];
        const o = {}; for (const x of ks) if (x in store) o[x] = JSON.parse(JSON.stringify(store[x]));
        return o;
      },
      async set(o) {
        if (failNext) { failNext = false; throw new Error('가짜 저장 실패'); }
        for (const [k, v] of Object.entries(o)) store[k] = JSON.parse(JSON.stringify(v));
      },
      async remove(ks) { for (const k of [].concat(ks)) delete store[k]; },
    } },
    alarms: { clear: async () => true, create: async () => {}, get: async () => null, onAlarm: ev },
    runtime: { onMessage: ev, id: 'x' },
    tabs: { onActivated: ev, onRemoved: ev, query: async () => [], sendMessage: async () => {} },
    windows: { WINDOW_ID_NONE: -1, getLastFocused: async () => ({ focused: true }), onFocusChanged: ev },
    action: { setIcon: async () => {}, setTitle: async () => {} },
  };
  function boot() {                                   // 서비스 워커 한 번 = 새 vm 문맥
    const ctx = { chrome, console, crypto: require('crypto').webcrypto, setTimeout, clearTimeout, Promise, Date, Math, JSON };
    ctx.self = ctx;
    vm.createContext(ctx);
    vm.runInContext(SRC + '\n;Object.assign(VERSION, { mode: "download" });', ctx);
    return ctx.RBCBG;
  }
  return { store, boot, failOnce() { failNext = true; } };
}

// 탭 쪽 문단 목록 흉내 (5-recorder paragraphs() 모양)
function makePage(id) {
  let alive = [], retired = [], k = 0;
  const unit = () => { k++; return { pid: `${id}u${k}`, charLen: 3, text: `t${k}`, pieces: [{ off: 0, chars: 3 }] }; };
  return {
    step() {
      const r = STREAM ? rnd() * 0.55 : rnd();
      if (r < 0.3 || !alive.length) alive.push(unit());
      else if (r < 0.55) { const u = alive[alive.length - 1]; u.text += 'x'; u.charLen++; }
      else if (r < 0.7) alive.splice(pick(alive.length + 1), 0, unit());
      else if (r < 0.82) { const q = pick(alive.length); const [u] = alive.splice(q, 1); retired.push({ ...u, after: q ? alive[q - 1].pid : null }); }
      else if (r < 0.9 && retired.length) { const [u] = retired.splice(pick(retired.length), 1); delete u.after; alive.splice(pick(alive.length + 1), 0, u); }
      else if (r < 0.95) { retired = []; alive = alive.filter(() => rnd() < 0.7); alive.push(unit()); }
      // 나머지 = 바뀐 것 없이 다시 보냄
    },
    list() {
      const one = (u, order, gone) => {
        const p = { pid: u.pid, order, charLen: u.charLen, text: u.text, pieces: u.pieces };
        if (gone) { p.retired = true; p.after = u.after || null; }
        return p;
      };
      return alive.map((u, i) => one(u, i, false)).concat(retired.map((u, i) => one(u, alive.length + i, true)));
    },
    pids() { return alive.map((u) => u.pid); },
  };
}

async function scenario() {
  const w = makeWorld();
  let bg = w.boot();
  await bg.handle({ rbc: 'start' }, {});
  const sessionId = bg.state().sessionId;
  const pages = { pA: makePage('A'), pB: makePage('B') };
  const segs = [['pA', 'sA1', 1], ['pA', 'sA2', 2], ['pB', 'sB1', 3]];
  // 정답 로그: 탭이 보낸 page 메시지 중 background 가 ok 로 받은 것마다 그때 전체 목록을 쓴 로그(옛 방식).
  //   ok 인데 page 기록이 없으면 정답 쪽에만 넣는다 — 잘못 건너뛰면 결과(records 수 포함)가 달라져 잡힌다.
  const baseLog = (await bg.readLog()).slice();
  const seen = () => baseLog.reduce((n, x) => Math.max(n, x.seq + 1), 0);
  let wrote = 0, total = 0, flushN = {};
  const steps = STREAM ? 150 : 20 + pick(60);
  for (let i = 0; i < steps; i++) {
    const [pageId, segId, tabId] = segs[pick(segs.length)];
    const pg = pages[pageId];
    pg.step();
    const all = pg.list();
    if (rnd() < 0.05) bg = w.boot();                   // 서비스 워커 재시작
    if (rnd() < 0.05) w.failOnce();                    // 다음 저장 하나 실패
    const m = { rbc: 'page', sessionId, pageId, segId, meta: { url: 'https://x/' + pageId + '?s=' + segId, n: i }, paragraphs: JSON.parse(JSON.stringify(all)) };
    let r = null;
    try { r = await bg.handle(m, { tab: { id: tabId } }); } catch (e) { /* 저장 실패 — 탭은 다음에 다시 보낸다 */ }
    if (r && r.ok) { wrote += r.pageWrote; total += r.pageTotal; }
    // 이번에 새로 쌓인 기록(state() 는 재시작 직후 빈 상태일 수 있어 로그 번호로 본다)
    const fresh = (await bg.readLog()).filter((x) => x.seq >= seen());
    const pageRec = fresh.find((x) => x.k === 'page');
    if (r && r.ok && !pageRec) {                       // 안 쓰고 넘김 → 옛 방식이면 썼을 기록
      baseLog.push({ seq: -1, k: 'page', t: i, pageId, segId, tabId, meta: m.meta, paragraphs: JSON.parse(JSON.stringify(all)) });
    }
    // 옛 방식 = page 기록마다 meta 와 전체 목록 (실제 기록의 meta 는 구간 첫 기록에만 있으므로 베끼지 않고 넣는다)
    for (const x of fresh) baseLog.push(x.k === 'page' ? Object.assign({}, x, { meta: m.meta, paragraphs: JSON.parse(JSON.stringify(all)) }) : x);
    // 기록된 문단을 참조하는 틱 (안 버려지게)
    const pids = pg.pids();
    if (pids.length) {
      flushN[segId] = (flushN[segId] || 0);
      try {
        await bg.handle({ rbc: 'flush', sessionId, pageId, segId, n: flushN[segId], events: [{ type: 'tick', t: i, centerPid: pids[pick(pids.length)] }] }, { tab: { id: tabId } });
        flushN[segId]++;
      } catch (e) { /* 저장 실패 */ }
      for (const x of (await bg.readLog()).filter((y) => y.seq >= seen())) baseLog.push(x);
    }
  }
  const log = await bg.readLog();
  const delta = bg.assemble(log);
  const base = bg.assemble(baseLog);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(delta)), JSON.parse(JSON.stringify(base)));
  const chars = (l) => l.filter((x) => x.k === 'page').reduce((n, x) => n + JSON.stringify([x.meta, x.paragraphs]).length, 0);
  return { wrote, total, deltaChars: chars(log), fullChars: chars(baseLog) };
}

(async () => {
  let w = 0, t = 0, dc = 0, fc = 0;
  for (let i = 0; i < N; i++) {
    seed = i + 1;
    try {
      const r = await scenario();
      w += r.wrote; t += r.total; dc += r.deltaChars; fc += r.fullChars;
    } catch (e) {
      console.error(`시나리오 ${i + 1}(seed ${i + 1}) 실패:\n`, e.message.slice(0, 2000));
      process.exit(1);
    }
  }
  console.log(`page-delta-check: 시나리오 ${N}개 전부 같음. 문단 쓴 수 ${w} / 받은 수 ${t} · page 기록 글자 ${dc} / 전체였다면 ${fc} (${(100 * dc / fc).toFixed(1)}%)`);
})();
