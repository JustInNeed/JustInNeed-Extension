#!/usr/bin/env node
// page 기록에 바뀐 문단만 쓰기(#91)가 합친 결과를 바꾸지 않는지 확인한다.
//   바꾸기 전 진짜 bg-core(커밋 706368a, git show 로 읽음)와 지금 bg-core 를 각각 가짜 chrome 위에 올리고
//   똑같은 메시지 · 똑같은 저장 실패 · 똑같은 서비스 워커 재시작을 넣은 뒤,
//   두 로그를 각자 assemble() 한 결과를 JSON 글자 그대로(키 순서 포함) 비교한다. 시계 · id 는 고정.
//   무작위로 섞는 것: 끝에 붙기 · 마지막 문단 늘기 · 중간 삽입(order 밀림) · 사라짐(retired) · 되살아남 · 전체 재스캔
//   · 한 목록 안 같은 pid 두 번(order 동률) · 탭 세 개 교차 · 다른 글이 같은 segId · 저장 실패 · 워커 재시작
//   · 정지 뒤 늦게 온 메시지 · 같은 워커에서 새 세션(지우기 전에 직전 세션도 비교)
//   · 저장 실패 위치 나눔(page 기록 쓰기 · 세션 상태 쓰기 · 뒤따르는 visit 쓰기 — 지금부터 k 번째 storage.set 실패).
//   응답의 ok · why(stale-session 등)도 두 세계가 같아야 한다. 맨 앞에 고정 사례(fixedCases)를 먼저 돌린다.
// 쓰는 법: node tools/page-delta-check.js [시나리오 수=300] [stream]
//   stream = ChatGPT 흉내(끝에 붙기 · 마지막 문단 늘기만) — 크기가 얼마나 주는지 보려고
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execSync } = require('child_process');

const BASE_COMMIT = '706368a';                         // #91 바로 전 main
const ROOT = path.join(__dirname, '..');
const NEW_SRC = fs.readFileSync(path.join(ROOT, 'recorder-core', 'bg-core.js'), 'utf8');
const OLD_SRC = execSync(`git show ${BASE_COMMIT}:recorder-core/bg-core.js`, { cwd: ROOT, encoding: 'utf8' });
const N = Number(process.argv[2]) || 300;
const STREAM = process.argv[3] === 'stream';

let seed = 1;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = (n) => Math.floor(rnd() * n);

// 한 세계 = 한 버전의 bg-core + 그 저장소. 저장소는 워커 재시작에도 남는다.
function makeWorld(src) {
  const store = {};
  let failIn = 0, clock = 1e12, uuid = 0;           // failIn = 앞으로 몇 번째 storage.set 을 실패시킬지 (0 = 안 함)
  const noop = () => {};
  const ev = { addListener: noop };
  const chrome = {
    storage: { local: {
      async get(k) {
        if (k == null) return JSON.parse(JSON.stringify(store));
        const o = {}; for (const x of [].concat(k)) if (x in store) o[x] = JSON.parse(JSON.stringify(store[x]));
        return o;
      },
      async set(o) {
        if (failIn && --failIn === 0) throw new Error('가짜 저장 실패');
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
  class FakeDate extends Date {
    constructor(...a) { super(...(a.length ? a : [clock])); }
    static now() { return clock; }
  }
  const world = {
    store, bg: null,
    boot() {                                           // 서비스 워커 한 번 = 새 vm 문맥
      const ctx = { chrome, console, Date: FakeDate, crypto: { randomUUID: () => 'sess-' + (++uuid) },
        setTimeout, clearTimeout, Promise, Math, JSON };
      ctx.self = ctx;
      vm.createContext(ctx);
      vm.runInContext(src + '\n;Object.assign(VERSION, { mode: "download" });', ctx);
      world.bg = ctx.RBCBG;
    },
    tick(ms) { clock += ms; },
    failAt(k) { failIn = k; },                        // page 처리 한 번 = set 4번(page 기록 · 상태 · visit 기록 · 상태)
  };
  world.boot();
  return world;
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
      const l = alive.map((u, i) => one(u, i, false)).concat(retired.map((u, i) => one(u, alive.length + i, true)));
      if (!STREAM && l.length && rnd() < 0.05) l.push(Object.assign({}, l[pick(l.length)], { text: 'dup' }));   // 같은 pid 두 번 · order 동률
      return l;
    },
    pids() { return alive.map((u) => u.pid); },
  };
}

async function scenario() {
  const worlds = [makeWorld(OLD_SRC), makeWorld(NEW_SRC)];
  const all2 = async (fn) => {                          // 두 세계에 같은 일. 실패 여부도 같아야 한다
    const r = [];
    for (const w of worlds) { try { r.push({ ok: await fn(w) }); } catch (e) { r.push({ err: e.message }); } }
    if (!!r[0].err !== !!r[1].err) throw new Error(`실패가 다름: 옛 ${r[0].err || 'ok'} / 새 ${r[1].err || 'ok'}`);
    const brief = (x) => JSON.stringify(x.ok && typeof x.ok === 'object' ? [x.ok.ok, x.ok.why] : null);
    if (brief(r[0]) !== brief(r[1])) throw new Error(`응답이 다름: 옛 ${brief(r[0])} / 새 ${brief(r[1])}`);
    return r[1].ok;
  };
  const compare = async (label) => {                    // 두 세계의 지금 로그를 합쳐 글자 그대로 비교
    const out = [];
    for (const w of worlds) {
      const log = await w.bg.readLog();
      out.push({ bundle: JSON.stringify(w.bg.assemble(log)), chars: log.filter((x) => x.k === 'page').reduce((n, x) => n + JSON.stringify(x).length, 0) });
    }
    if (out[0].bundle !== out[1].bundle) {
      const a = out[0].bundle, b = out[1].bundle;
      let k = 0; while (k < a.length && a[k] === b[k]) k++;
      throw new Error(`${label}: 합친 결과가 다름 (글자 ${k}):\n  옛 …${a.slice(Math.max(0, k - 80), k + 120)}\n  새 …${b.slice(Math.max(0, k - 80), k + 120)}`);
    }
    return out;
  };
  const sessionId = () => worlds[1].bg.state().sessionId;
  await all2((w) => w.bg.handle({ rbc: 'start' }, {}));
  const pages = { pA: makePage('A'), pB: makePage('B') };
  // 마지막 줄: 다른 글(pB)이 pA 의 segId 를 다시 씀 — 정상 경로엔 없지만 assemble 기준(pageId, segId)과 같아야 한다
  const segs = [['pA', 'sA1', 1], ['pA', 'sA2', 2], ['pB', 'sB1', 3], ['pB', 'sA1', 4]];
  const flushN = {};
  let wrote = 0, total = 0, stopped = false;
  const steps = STREAM ? 150 : 20 + pick(60);
  for (let i = 0; i < steps; i++) {
    const [pageId, segId, tabId] = STREAM ? segs[pick(3)] : segs[pick(segs.length)];
    const pg = pages[pageId];
    pg.step();
    const list = pg.list();
    worlds.forEach((w) => w.tick(150));
    if (rnd() < 0.05) worlds.forEach((w) => w.boot());          // 서비스 워커 재시작
    if (rnd() < 0.05) { const k = 1 + pick(4); worlds.forEach((w) => w.failAt(k)); }   // 저장 실패 위치를 나눠서
    if (!STREAM && !stopped && rnd() < 0.02) {                   // 정지 → 늦게 온 메시지(아래)는 계속 받는다
      await all2((w) => w.bg.handle({ rbc: 'stop' }, {})); stopped = true;
    } else if (!STREAM && stopped && rnd() < 0.2) {              // 같은 워커에서 새 세션 — 지우기 전에 직전 세션 비교
      await compare('직전 세션');
      await all2((w) => w.bg.handle({ rbc: 'start' }, {})); stopped = false;
    }
    const sid = sessionId();
    const meta = { url: `https://x/${pageId}?s=${segId}`, n: i };
    const r = await all2((w) => w.bg.handle({ rbc: 'page', sessionId: sid, pageId, segId, meta, paragraphs: JSON.parse(JSON.stringify(list)) }, { tab: { id: tabId } }));
    if (r && r.ok) { wrote += r.pageWrote; total += r.pageTotal; }
    const pids = pg.pids();
    if (pids.length) {
      const key = sid + segId;
      flushN[key] = flushN[key] || 0;
      const n = flushN[key]++;
      const centerPid = pids[pick(pids.length)];          // 무작위는 두 세계 밖에서 한 번만
      await all2((w) => w.bg.handle({ rbc: 'flush', sessionId: sid, pageId, segId, n, events: [{ type: 'tick', t: i, centerPid }] }, { tab: { id: tabId } }));
    }
  }
  const out = await compare('마지막 세션');
  return { wrote, total, oldChars: out[0].chars, newChars: out[1].chars };
}

// 고정 사례: 바뀐 것 없는 다음 기록 · 같은 글 새 구간 (Codex 2차 검토). 새 코드의 로그 모양을 직접 본다.
//   A 구간 [p] → meta + [p] / A 구간 [p] 다시 → meta 키 없음 + [] / B 구간 [p] → B 의 meta + []
async function fixedCases() {
  const w = makeWorld(NEW_SRC);
  await w.bg.handle({ rbc: 'start' }, {});
  const sid = w.bg.state().sessionId;
  const p = [{ pid: 'p', order: 0, charLen: 1, text: 'x', pieces: [] }];
  const send = (segId, n) => w.bg.handle({ rbc: 'page', sessionId: sid, pageId: 'g', segId, meta: { url: 'u' + segId }, paragraphs: p }, { tab: { id: n } });
  await send('A', 1); await send('A', 1); await send('B', 2);
  const pg = (await w.bg.readLog()).filter((x) => x.k === 'page').map((x) => [x.segId, 'meta' in x ? x.meta.url : '(없음)', x.paragraphs.length]);
  const want = [['A', 'uA', 1], ['A', '(없음)', 0], ['B', 'uB', 0]];
  if (JSON.stringify(pg) !== JSON.stringify(want)) throw new Error(`고정 사례 다름: ${JSON.stringify(pg)} (기대 ${JSON.stringify(want)})`);
}

(async () => {
  try { await fixedCases(); } catch (e) { console.error(e.message); process.exit(1); }
  let w = 0, t = 0, oc = 0, nc = 0;
  for (let i = 0; i < N; i++) {
    seed = i + 1;
    try {
      const r = await scenario();
      w += r.wrote; t += r.total; oc += r.oldChars; nc += r.newChars;
    } catch (e) {
      console.error(`시나리오 ${i + 1}(seed ${i + 1}) 실패:\n`, e.message.slice(0, 2000));
      process.exit(1);
    }
  }
  console.log(`page-delta-check: 시나리오 ${N}개, 옛 코드(${BASE_COMMIT})와 합친 결과 글자까지 같음. ` +
    `문단 쓴 수 ${w} / 받은 수 ${t} · page 기록 글자 새 ${nc} / 옛 ${oc} (${(100 * nc / oc).toFixed(1)}%)`);
})();
