// idle-scan-check.js — 실사용 버전 기록 전 스캔 끄기 시험 (#96)
//   실제 content 0~11 을 manifest 순서대로 jsdom 에 올리고, background 대신 가짜 hello · 방송을 준다.
//   1) 실사용 대기(hello = stop · mode server): 부팅 첫 스캔 안 돎 · DOM 이 바뀌어도 재스캔 없음
//   2) 시작 방송이 오면: 미뤄 둔 첫 스캔이 돌고 → 선출 → 기록 시작(본문 준비)
//   3) 기록 중에 열린 문서(hello = start · server): 전처럼 첫 스캔 → 합류
//   4) 데이터 수집 버전(hello mode download) · hello 답 없음: 전처럼 부팅 첫 스캔
//   5) 정지 방송 뒤: DOM 이 바뀌어도 재스캔 없음 · 손으로 doScan() 은 됨 (+ 대기 중 SPA 주소 바뀜도 미룸)
// 돌리기: node tools/idle-scan-check.js   (레이아웃 · 실제 크롬 · iframe 블로그는 서현 실측)
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const LIST = ['vendor/readability.js', 'content/0-core.js', 'content/1-stream.js', 'content/2-units.js', 'content/3-hittest.js',
  'content/4-input.js', 'content/5-recorder.js', 'content/6-frames.js', 'content/7-observer.js', 'content/8-overlay.js',
  'content/9-panel.js', 'content/10-boot.js', 'content/11-session.js'];
const SRC = LIST.map((f) => fs.readFileSync(path.join(ROOT, 'recorder-core', f), 'utf8'));
let fail = 0;
const ok = (c, msg) => { console.log(`${c ? 'OK  ' : 'FAIL'} ${msg}`); if (!c) fail++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const para = Array.from({ length: 8 }, (_, i) => `<p>시험 문단 ${i + 1}. 이 문단은 기록 전 스캔 끄기 시험을 위해 넣은 충분히 긴 본문 글입니다. 글자가 꽤 있어야 유닛이 됩니다.</p>`).join('');

function page(hello) {
  const dom = new JSDOM(`<html><body><article><h1>제목</h1>${para}</article></body></html>`,
    { url: 'https://example.com/post/1', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  const sent = [];
  const state = { hello };
  let onMsg = null;
  w.chrome = {
    runtime: {
      id: 'x',
      sendMessage(m) {
        sent.push(m.rbc);
        if (m.rbc === 'hello') return Promise.resolve(state.hello);   // 가짜 background: 마지막 방송 상태
        return Promise.resolve({ ok: true });
      },
      onMessage: { addListener(f) { onMsg = f; } },
      getURL: (p) => p,
    },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
  };
  let scans = 0;
  for (let i = 0; i < SRC.length; i++) {
    w.eval(SRC[i]);
    if (LIST[i] === 'content/2-units.js') {                         // 다시 읽기(rescan) 횟수를 센다
      const orig = w.RBC.units.rescan;
      w.RBC.units.rescan = (o) => { scans++; return orig(o); };
      w.RBC.bus.on('units:scanned', () => { scans++; });          // 스캔 명령(2-units 안쪽 rescan)도 센다
    }
  }
  return { w, sent, scans: () => scans, msg: (m) => { state.hello = m; onMsg(m, {}, () => {}); } };
}
const startMsg = { rbc: 'start', sessionId: 's1', epoch: Date.now(), mode: 'server', skip: [] };

(async () => {
  // 1 · 2
  let p = page({ rbc: 'stop', sessionId: null, mode: 'server', skip: [] });
  await wait(1500);
  ok(p.scans() === 0 && p.w.RBC.units.count() === 0, `실사용 대기: 부팅 첫 스캔 안 돎 (다시 읽기 ${p.scans()}회 · 유닛 ${p.w.RBC.units.count()})`);
  ok(p.w.RBC.frames.quiet() === true && p.w.RBC.frames.bootHeld() === true, '조용히 켜짐 · 첫 스캔 미룸');
  p.w.document.querySelector('article').insertAdjacentHTML('beforeend', '<p>나중에 붙은 문단입니다. 대기 중에는 이걸 읽으면 안 됩니다. 충분히 긴 글.</p>');
  await wait(4000);
  ok(p.scans() === 0, `실사용 대기: DOM 이 바뀌어도 다시 읽기 없음 (${p.scans()}회)`);
  p.w.history.pushState({}, '', '/post/2');                       // SPA 글 옮김 (11-session checkUrl, 검토 12-01)
  await wait(1500);
  ok(p.scans() === 0 && p.w.RBC.frames.bootHeld() === true, `실사용 대기: SPA 주소가 바뀌어도 읽지 않고 미룸 (${p.scans()}회)`);
  p.msg(startMsg);
  await wait(1200);
  ok(p.w.RBC.frames.quiet() === false && p.w.RBC.units.count() > 0, `시작 방송 → 미뤄 둔 첫 스캔 → 유닛 ${p.w.RBC.units.count()}개`);
  ok(p.w.RBC.frames.isPrimary() && (p.w.RBC.recorder.isSettling() || p.w.RBC.recorder.isRecording()), '선출 → 기록 시작(본문 준비 중 또는 기록 중)');

  // 3 기록 중에 열린 문서
  p = page(Object.assign({}, startMsg));
  await wait(1500);
  ok(p.w.RBC.units.count() > 0 && (p.w.RBC.recorder.isSettling() || p.w.RBC.recorder.isRecording()), `기록 중 새 문서: 첫 스캔 · 합류 (유닛 ${p.w.RBC.units.count()})`);

  // 4 데이터 수집 버전 · 답 없음
  p = page({ rbc: 'stop', sessionId: null, mode: 'download', skip: [] });
  await wait(1500);
  ok(p.w.RBC.units.count() > 0 && p.w.RBC.frames.quiet() === false, `데이터 수집 버전 대기: 전처럼 첫 스캔 (유닛 ${p.w.RBC.units.count()})`);
  p = page(null);
  await wait(1500);
  ok(p.w.RBC.units.count() > 0 && p.w.RBC.frames.quiet() === null, `hello 답 없음: 전처럼 첫 스캔 (유닛 ${p.w.RBC.units.count()})`);

  // 5 정지 뒤
  p = page(Object.assign({}, startMsg));
  await wait(1500);
  p.msg({ rbc: 'stop', sessionId: 's1', mode: 'server', skip: [] });
  await wait(300);
  const before = p.scans();
  p.w.document.querySelector('article').insertAdjacentHTML('beforeend', '<p>정지 뒤에 붙은 문단입니다. 이걸 다시 읽으면 안 됩니다. 충분히 긴 글.</p>');
  await wait(4000);
  ok(p.w.RBC.frames.quiet() === true && p.scans() === before, `정지 뒤: 조용히 · DOM 이 바뀌어도 다시 읽기 없음 (${p.scans() - before}회)`);
  let manual = 0;
  p.w.RBC.bus.on('units:scanned', () => { manual++; });   // 스캔 명령은 2-units 안쪽 rescan 을 불러 위 셈에 안 잡힌다
  p.w.RBC.frames.doScan();
  await wait(800);
  ok(manual > 0, `정지 뒤 손으로 doScan() 은 됨(디버그 예외) — 스캔 ${manual}회`);

  console.log(fail ? `\n실패 ${fail}개` : '\n전부 통과');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
