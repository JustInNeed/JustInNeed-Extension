// editable-check.js — 스트림 글이 든 편집 칸(contenteditable) 찾기 시험 (#95 청크 4)
//   실제 0-core · 1-stream · 2-units 를 jsdom 에 올려 RBC.stream.editables() 를 본다.
//   1) 만든 글 3개: 본문 안 리치텍스트 댓글창 · 문서 전체가 편집 칸(노션류) · 편집 칸 없음
//   2) 인자로 준 저장 HTML 마다 편집 칸 수 · 글자 수 (조사용)
// 돌리기: node tools/editable-check.js [저장 html ...]   (레이아웃 · 오버레이 그림은 서현 실측)
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const SRC = ['recorder-core/vendor/readability.js', 'recorder-core/content/0-core.js',
  'recorder-core/content/1-stream.js', 'recorder-core/content/2-units.js'].map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8'));
let fail = 0;
const ok = (c, msg) => { console.log(`${c ? 'OK  ' : 'FAIL'} ${msg}`); if (!c) fail++; };

function run(html, url = 'https://example.com/post/1') {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  // jsdom 은 isContentEditable 을 구현하지 않는다 → 속성으로 흉내 (크롬과 같은 상속 규칙)
  Object.defineProperty(w.HTMLElement.prototype, 'isContentEditable', { configurable: true, get() {
    for (let e = this; e; e = e.parentElement) {
      const v = e.getAttribute && e.getAttribute('contenteditable');
      if (v != null) return v !== 'false';
    }
    return false;
  } });
  for (const s of SRC) w.eval(s);
  w.RBC.units.rescan({});
  return { w, ed: w.RBC.stream.editables(), units: w.RBC.units.all() };
}
const para = (n) => Array.from({ length: n }, (_, i) => `<p>본문 문단 ${i + 1}. 이 글은 시험용으로 만든 충분히 긴 문단입니다. 읽기 기록이 이 글자를 모읍니다.</p>`).join('');

if (process.argv.length <= 2) {
  let r = run(`<html><body><article><h1>제목</h1>${para(6)}<form><div contenteditable="true" role="textbox">쓰다 만 댓글: 비밀 이야기</div></form></article></body></html>`);
  ok(r.ed.length === 1 && r.ed[0].chars === '쓰다 만 댓글: 비밀 이야기'.length, `본문 안 댓글 편집 칸 → 1개 · ${r.ed[0] && r.ed[0].chars}자`);
  ok(r.units.some((u) => /쓰다 만 댓글/.test(u.text)), '그 글은 지금도 유닛에 들어감(막지 않음 — 표시만)');
  r = run(`<html><body><main><div contenteditable="true"><h1>노션 문서</h1>${para(6).replace(/<p>/g, '<div><p contenteditable="true">').replace(/<\/p>/g, '</p></div>')}</div></main></body></html>`);
  ok(r.ed.length === 1, `문서 전체가 편집 칸 → 가장 바깥 칸 1개로 묶임 (${r.ed.length}개 · ${r.ed[0] && r.ed[0].chars}자)`);
  r = run(`<html><body><article><h1>제목</h1>${para(6)}<textarea>입력창 글</textarea></article></body></html>`);
  ok(r.ed.length === 0 && !r.units.some((u) => /입력창 글/.test(u.text)), '편집 칸 없음 · textarea 는 원래 빠짐 → 0개');
  console.log(fail ? `\n실패 ${fail}개` : '\n전부 통과');
  process.exit(fail ? 1 : 0);
}
for (const f of process.argv.slice(2)) {
  try {
    const r = run(fs.readFileSync(f, 'utf8'));
    if (r.ed.length) console.log(`${path.basename(f)}: 편집 칸 ${r.ed.length}개 · ${r.ed.map((e) => `${e.el.tagName.toLowerCase()}${e.el.id ? '#' + e.el.id : ''} ${e.chars}자`).join(', ')}`);
  } catch (e) { console.log(`${path.basename(f)}: 오류 ${e.message}`); }
}
