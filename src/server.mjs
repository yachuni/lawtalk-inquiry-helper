// 승인 화면 서버 (이 PC 안에서만 접속: http://127.0.0.1:3939)
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, loadConfig } from './paths.mjs';
import { ensureChrome, getPage } from './browser.mjs';
import * as core from './core.mjs';
import * as fu from './followup.mjs';
import * as duty from './duty.mjs';
import * as store from './store.mjs';
import * as criteria from './criteria.mjs';
import * as gpt from './gpt.mjs';
import { checkForUpdate } from './update.mjs';

const cfg = loadConfig();
const appUrl = `http://127.0.0.1:${cfg.serverPort}/`;
// --managed: 법승도우미가 켜고 지켜보는 모드. 자기 아이콘은 띄우지 않고(법승도우미 아이콘 사용),
// 업데이트 뒤에는 코드 75로 끝나 법승도우미가 5초 뒤 다시 켜게 한다.
const MANAGED = process.argv.includes('--managed');
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

function notifyPopup(title, text) {
  const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', join(ROOT, 'src', 'notify.ps1'), '-Title', title, '-Text', text], { stdio: 'ignore', windowsHide: true });
  p.unref();
}
if (MANAGED) core.setNotifier(notifyPopup);

// 작업 표시줄 상태 아이콘 (이미 떠 있으면 tray.ps1이 알아서 종료). 법승도우미 연동 모드에서는 안 띄움.
function startTray() {
  if (MANAGED) return;
  const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', join(ROOT, 'src', 'tray.ps1'), '-Port', String(cfg.serverPort), '-Root', ROOT], { stdio: 'ignore', windowsHide: true });
  // 주의: detached:true로 띄우면 콘솔 없는 PowerShell이 즉시 종료됨(아이콘 안 뜸)
  p.unref();
}
async function focusApp() {
  const app = await getPage(appUrl, { navigate: false });
  await app.bringToFront();
}
// 화면용 상태: 기본 상태 + 답변 진행(4·5단계) 정보
let handover = null; // 당번을 막 넘겨받은 뒤 준비 단계 {step, since}
function fullState() {
  const s = core.snapshot();
  for (const i of s.items) {
    if (!i.track || i.track.dismissed) continue;
    i.trackView = {
      stageText: fu.STAGE_TEXT[i.track.stage] || i.track.stage,
      action: fu.needsAction(i),
      remind: fu.needsReminder(i),
      reminderText: fu.reminderText(i),
      answerText: i.track.parts ? fu.joinParts(i.track.parts) : '',
      sep: fu.PART_SEP,
      reviewText: cfg.reviewRequestText,
      reviewer: cfg.reviewer.name,
    };
  }
  // 대표님 검토 대기 (개인 메시지로 다시 부탁드릴 때): 마감 급한 순, 스레드 바로가기 링크
  const spaceId = new URL(cfg.chatSpaceUrl).pathname.split('/').pop();
  s.reviewWait = s.items
    .filter((i) => i.track && !i.track.dismissed && i.track.stage === 'reviewing')
    .sort((a, b) => (a.deadline || '').localeCompare(b.deadline || ''))
    .map((i) => ({ id: i.id, client: i.client, lawyer: i.lawyer, deadline: i.deadline, deadlineText: i.deadlineText, requestedAt: i.track.reviewRequested,
      link: i.track.topicId ? `https://chat.google.com/room/${spaceId}/${i.track.topicId}` : cfg.chatSpaceUrl }));
  s.reviewerName = cfg.reviewer.name;
  s.tracking = fu.isBusy();
  s.lastTrack = fu.lastTrackAt();
  s.duty = duty.view();
  s.handover = handover && s.duty.active ? { step: handover.step, secs: Math.round((Date.now() - handover.since) / 1000) } : null;
  if (!s.duty.active && s.duty.dutyPeer) {
    // 대기 PC 화면: 당번 PC가 알려 준 상태로
    const p = s.duty.dutyPeer;
    Object.assign(s, { lastScan: p.lastScan || null, lastTrack: p.lastTrack || null, nowDoing: p.nowDoing || '', scanning: false, tracking: false });
    s.problems = (p.problemsFull || []).map((x) => ({ ...x, title: `당번 PC(${s.duty.dutyLabel}): ${x.title}` }));
  }
  return s;
}
function hubStatus() {
  const dv = duty.view();
  if (!dv.active) {
    // 대기 PC: 당번이 누구인지만
    const badges = [];
    if (!dv.myName && dv.shared) badges.push({ text: '이 PC 담당자를 골라 주세요 ([화면 보기])', cls: 'warn' });
    if (dv.reason === 'nodrive') badges.push({ text: '공유 드라이브(G:)를 찾지 못해 쉬는 중', cls: 'warn' });
    else if (dv.reason === 'starting') badges.push({ text: '당번 확인 중…' });
    else if (dv.away) badges.push({ text: '부재 설정됨 · 다른 PC가 처리', cls: 'ok' });
    else badges.push({ text: `대기 중 · 당번 ${dv.dutyLabel || '없음'}`, cls: dv.dutyLabel ? 'ok' : 'warn' });
    if (dv.dutyPeer?.problems?.length) badges.push({ text: `당번 PC: ${dv.dutyPeer.problems[0]}`, cls: 'warn' });
    return { version: VERSION, idle: !busy(), pending: 0, badges };
  }
  const items = Object.values(core.snapshot().items);
  const todo = items.filter((i) => fu.needsAction(i)).length;
  const st = core.hubStatus(VERSION, { todo, busy: fu.isBusy() });
  if (todo) st.badges.splice(1, 0, { text: `답변 진행 할 일 ${todo}건`, cls: 'warn' });
  return st;
}
const busy = () => core.isBusy() || fu.isBusy();

const html = () => readFileSync(join(ROOT, 'public', 'index.html'), 'utf8');

function send(res, code, body, type = 'application/json; charset=utf-8') {
  // Content-Length를 꼭 붙임: 법승도우미의 간단한 HTTP 읽기는 chunked 응답을 못 읽는다
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': buf.length, Connection: 'close' });
  res.end(buf);
}
async function readBody(req) {
  let s = '';
  for await (const ch of req) s += ch;
  return s ? JSON.parse(s) : {};
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(/^\/api\/items\/([\w-]+)\/(\w+)$/);
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, html(), 'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, fullState());
    // 당번 정하기: 이 PC 담당자, 부재, 지금 내가 맡기
    if (req.method === 'POST' && url.pathname === '/api/duty') {
      const b = await readBody(req);
      if (b.operator) duty.setMyName(b.operator);
      if ('away' in b) duty.setAway(b.away);
      if ('takeover' in b) {
        duty.setTakeover(b.takeover);
        if (b.takeover) { duty.setAway(false); core.logEvent(`${duty.label(duty.me())} PC에서 [지금 내가 맡기]를 눌렀어요`, 'info'); }
      }
      dutyTick();
      return send(res, 200, { ok: true, duty: duty.view() });
    }
    // 처리 동작은 당번 PC에서만 (두 PC가 같은 문의를 처리하지 않게)
    // 대기 PC에서도 되는 것: 로톡에서 보기(이 PC 크롬), 추가 메시지 [확인함](당번 PC에 부탁)
    if (req.method === 'POST' && m && !duty.isActive() && m[2] === 'followup') {
      duty.request({ action: 'followup', id: m[1] });
      return send(res, 200, { ok: true, queued: true });
    }
    if (req.method === 'POST' && (m || ['/api/track', '/api/scan'].includes(url.pathname)) && !duty.isActive() && !(m && m[2] === 'open')) {
      const dv = duty.view();
      return send(res, 409, { error: dv.dutyLabel ? `지금 당번은 ${dv.dutyLabel} PC입니다. 처리는 당번 PC에서 해 주세요. (급하면 위쪽 [지금 내가 맡기])` : '이 PC는 지금 당번이 아닙니다. 위쪽 당번 상자를 확인해 주세요.' });
    }
    if (req.method === 'POST' && url.pathname === '/api/track') { fu.trackAll(); return send(res, 200, { ok: true }); }
    if (req.method === 'POST' && url.pathname === '/api/scan') { core.scan(); return send(res, 200, { ok: true }); }
    // 질문 거르기 기준 (세 PC 공용, 어느 PC에서든 고칠 수 있음)
    if (req.method === 'GET' && url.pathname === '/api/filter-criteria') return send(res, 200, criteria.info());
    if (req.method === 'POST' && url.pathname === '/api/filter-criteria') {
      const b = await readBody(req);
      if (b.reset) { criteria.reset(); core.logEvent(`${duty.label(duty.me())} PC에서 질문 거르기 기준을 기본으로 되돌렸어요`, 'info'); }
      else { criteria.save(b.text); core.logEvent(`${duty.label(duty.me())} PC에서 질문 거르기 기준을 바꿨어요`, 'info'); }
      return send(res, 200, criteria.info());
    }
    // 시험해 보기: 저장하지 않은 기준으로 예시 문의를 분류만 해 봄 (아무것도 보내지 않음)
    if (req.method === 'POST' && url.pathname === '/api/filter-test') {
      const b = await readBody(req);
      if (!String(b.content || '').trim()) return send(res, 400, { error: '시험할 문의 내용을 넣어 주세요.' });
      const r = await gpt.classify('시험', String(b.content), String(b.text || '').trim() || undefined);
      return send(res, 200, { filter: r.filter, filterReason: r.filterReason, category: r.category, reason: r.reason });
    }
    // 거름에 추가: 문의를 분석해 고친 기준 안 + 시험 결과 (저장 안 함)
    if (req.method === 'POST' && url.pathname === '/api/filter-learn') {
      const b = await readBody(req);
      const content = String(b.content || '').trim();
      if (content.length < 10) return send(res, 400, { error: '거를 문의 내용을 붙여 넣어 주세요.' });
      const plan = await gpt.learnFilter(content, b.note);
      plan.criteria = String(plan.criteria || '').trim();
      if (plan.criteria.length < 20 || plan.criteria.length > 6000) return send(res, 500, { error: 'GPT가 만든 기준 길이가 이상해요. 다시 눌러 주세요.' });
      // 새 문의 + 예전 시험 문의를 고친 기준으로 분류해 봄 (5개씩 동시에)
      const cases = [{ expect: 'filter', text: content, isNew: true }, ...criteria.testCases()];
      const tests = new Array(cases.length);
      let next = 0;
      await Promise.all(Array.from({ length: 5 }, async () => {
        while (next < cases.length) {
          const i = next++;
          const c = cases[i];
          try {
            const r = await gpt.classify('시험', c.text, plan.criteria);
            tests[i] = { text: c.text, isNew: !!c.isNew, expect: c.expect, got: r.filter, why: r.filterReason, ok: (r.filter !== 'none') === (c.expect === 'filter') };
          } catch (e) { tests[i] = { text: c.text, isNew: !!c.isNew, expect: c.expect, got: '시험 실패', why: e.message, ok: false }; }
        }
      }));
      return send(res, 200, { ...plan, tests });
    }
    if (req.method === 'POST' && url.pathname === '/api/filter-learn/save') {
      const b = await readBody(req);
      criteria.save(b.criteria);
      if (String(b.gist || '').trim()) criteria.addCase({ expect: 'filter', kind: String(b.kind || ''), text: String(b.gist).trim() });
      core.logEvent(`${duty.label(duty.me())} PC에서 거름 기준에 질문을 추가했어요 (${b.kind || ''}: ${String(b.change || '').slice(0, 80)})`, 'info');
      return send(res, 200, criteria.info());
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') { core.saveSettings(await readBody(req)); return send(res, 200, { ok: true }); }
    // 법승도우미용: 상태(카드 표시), 화면 보기, 끄기
    if (req.method === 'GET' && url.pathname === '/api/status') return send(res, 200, hubStatus());
    if (req.method === 'POST' && (url.pathname === '/api/focus' || url.pathname === '/api/show')) {
      // 법승도우미는 2초만 기다리므로 먼저 답하고 화면은 그 뒤에 띄운다
      send(res, 200, { ok: true });
      ensureChrome([cfg.lawtalkInquiryUrl, cfg.chatSpaceUrl, appUrl]).then(focusApp).catch((e) => console.error('화면 보기 실패:', e.message));
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/api/shutdown' || url.pathname === '/api/quit')) {
      send(res, 200, { ok: true });
      duty.stop();
      setTimeout(() => process.exit(0), 300);
      return;
    }
    if (req.method === 'POST' && m) {
      const [, id, action] = m;
      const body = await readBody(req);
      if (action === 'approve') {
        const messages = await core.approve(id, body);
        // A(직접 답변)로 기록했으면 2분 확인을 기다리지 않고 바로 답변 초안을 준비
        if (store.load().items[id]?.track?.stage === 'drafting') fu.trackOne(id).catch((e) => console.error('A 초안 준비 실패:', e.message));
        return send(res, 200, { ok: true, messages });
      }
      if (action === 'skip') { core.skip(id); return send(res, 200, { ok: true }); }
      if (action === 'manual') return send(res, 200, { ok: true, messages: core.markManual(id, body.lawyer) });
      if (action === 'manualdone') return send(res, 200, { ok: true, messages: await fu.manualDone(id) });
      if (action === 'unfilter') return send(res, 200, { ok: true, messages: await core.unfilter(id) });
      if (action === 'regen') { await core.regenerate(id); return send(res, 200, { ok: true }); }
      if (action === 'followup') { core.dismissFollowup(id); return send(res, 200, { ok: true }); }
      // 4·5단계 (답변 진행)
      if (action === 'review') return send(res, 200, { ok: true, messages: await fu.requestReview(id, body) });
      if (action === 'remind') return send(res, 200, { ok: true, messages: await fu.remind(id, body) });
      if (action === 'finish') return send(res, 200, { ok: true, messages: await fu.finish(id, body) });
      if (action === 'trackdismiss') { fu.dismiss(id); return send(res, 200, { ok: true }); }
      if (action === 'trackcheck') { await fu.trackOne(id); return send(res, 200, { ok: true }); }
      if (action === 'regenclosing') { await fu.regen(id, 'closing'); return send(res, 200, { ok: true }); }
      if (action === 'regenanswer') { await fu.regen(id, 'answerA'); return send(res, 200, { ok: true }); }
      if (action === 'open') {
        await ensureChrome([]); // 대기 PC는 크롬이 꺼져 있을 수 있음
        const p = await getPage(`https://www.lawtalk.co.kr/manager/inquiry/${id}?filter=all`);
        await p.goto(`https://www.lawtalk.co.kr/manager/inquiry/${id}?filter=all`);
        await p.bringToFront();
        return send(res, 200, { ok: true });
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
});

// 이미 실행 중이면 새로 띄우지 않고 기존 승인 화면만 앞으로
server.on('error', async (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log('이미 실행 중입니다. 승인 화면을 엽니다.');
    try { await fetch(appUrl + 'api/focus', { method: 'POST' }); } catch {}
    startTray();
    process.exit(0);
  }
  console.error(e);
  process.exit(1);
});

server.listen(cfg.serverPort, '127.0.0.1', async () => {
  console.log(`로톡 빠른문의 도우미 실행 중: ${appUrl}`);
  startTray();
  try {
    // 3대 운영(공유 폴더 있음)에서 법승도우미가 켠 경우: 크롬은 당번이 됐을 때만 엶 (대기 PC는 [화면 보기]를 눌러야 열림)
    if (!(MANAGED && duty.sharedDir())) await ensureChrome([cfg.lawtalkInquiryUrl, cfg.chatSpaceUrl, appUrl]);
    if (!MANAGED) await focusApp();
  } catch (e) {
    console.error('크롬 시작 실패:', e.message);
  }
  // 답변 진행 상황(스레드) 확인: 처음 1분 뒤, 그 뒤 trackMinutes 마다 (새 문의 확인 중이면 다음으로)
  // 두 확인은 같은 구글챗 화면을 쓰므로 서로 겹치지 않게 (하나가 돌고 있으면 이번 차례는 건너뜀), 시작 시점도 30초 어긋나게
  // 당번 PC만 일함 (30초마다 당번 확인·신호)
  setInterval(dutyTick, 30 * 1000);
  setTimeout(dutyTick, 95 * 1000);
  const track = () => { if (duty.isActive() && !core.isBusy()) fu.trackAll().catch((e) => console.error('진행 확인 실패:', e.message)); };
  setTimeout(() => { track(); setInterval(track, (cfg.trackMinutes || 10) * 60 * 1000); }, 130 * 1000);
  if (cfg.autoScanMinutes > 0) {
    setInterval(() => { if (duty.isActive() && !fu.isTracking()) core.scan(); }, cfg.autoScanMinutes * 60 * 1000);
    console.log(`${cfg.autoScanMinutes}분마다 새 문의를 자동 확인합니다.`);
  }
  // 5분마다(updateCheckMinutes) GitHub 업데이트 확인 → 새 버전이면 (작업 중이 아닐 때) 받아서 재시작
  setInterval(() => {
    if (busy()) return;
    const r = checkForUpdate();
    if (r.updated) {
      console.log(`업데이트 적용: ${r.message} → 재시작`);
      restartSelf();
    }
  }, (cfg.updateCheckMinutes || 5) * 60 * 1000);
});

// 당번 확인: 이번에 당번이 되면 바로 새 문의 확인, 당번이 아니게 되면 하던 일만 끝내고 쉼
let wasActive = false;
function dutyTick() {
  let rev = 0;
  try { rev = store.load().rev || 0; } catch {}
  const dec = duty.decide(rev);
  if (dec.active && !wasActive) {
    if (duty.seedShared()) console.log('이 PC의 처리 상태를 공유 폴더로 옮겼습니다.');
    if (dec.reason !== 'legacy') core.logEvent(`${duty.label(duty.me())} PC가 당번을 맡았어요`, 'info');
    // 넘겨받는 단계를 화면에 보여 주고, 단계별 걸린 시간을 활동 기록에 남김
    const t0 = Date.now();
    handover = { step: '전용 크롬 여는 중', since: t0 };
    ensureChrome([cfg.lawtalkInquiryUrl, cfg.chatSpaceUrl, appUrl])
      .catch((e) => console.error('크롬 시작 실패:', e.message))
      .then(async () => {
        const t1 = Date.now();
        if (handover) handover.step = '첫 확인 중 (새 문의)';
        await new Promise((r) => setTimeout(r, 1000));
        if (duty.isActive() && !busy()) await core.scan().catch(() => {});
        if (dec.reason !== 'legacy') core.logEvent(`당번 준비 끝 — 크롬 여는 데 ${Math.round((t1 - t0) / 1000)}초, 첫 확인 ${Math.round((Date.now() - t1) / 1000)}초`, 'info');
        handover = null;
      });
  }
  if (!dec.active && wasActive && dec.reason !== 'nodrive') console.log('당번이 바뀌어 쉽니다:', dec.duty);
  wasActive = dec.active;
  if (dec.active) {
    // 대기 PC들이 부탁한 일 처리 (추가 메시지 [확인함])
    for (const r of duty.takeRequests()) if (r.action === 'followup' && r.id) core.dismissFollowup(r.id);
    duty.cleanLocalCopies();
  }
  const s = core.snapshot();
  duty.beat(dec.active || busy(), {
    version: VERSION, stateRev: rev, lastScan: s.lastScan, lastTrack: fu.lastTrackAt(), nowDoing: s.nowDoing,
    problems: s.problems.map((p) => p.title), problemsFull: s.problems,
  });
}

function restartSelf() {
  server.close();
  duty.stop(3 * 60000); // 업데이트로 곧 다시 켜짐 → 다른 PC가 3분 동안 당번을 가져가지 않음
  if (MANAGED) {
    // 법승도우미가 '저절로 멈춤'으로 보고 5초 뒤 새 버전으로 다시 켠다
    setTimeout(() => process.exit(75), 500);
    return;
  }
  // 새 프로그램은 포트가 비워진 뒤 뜨도록 잠시 기다렸다 실행 (상태 아이콘은 그대로 유지)
  const bat = join(ROOT, '실행.bat');
  const p = spawn('cmd.exe', ['/d', '/s', '/c', `"timeout /t 3 /nobreak >nul & "${bat}""`], { cwd: ROOT, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true });
  p.unref();
  setTimeout(() => process.exit(0), 500);
}
