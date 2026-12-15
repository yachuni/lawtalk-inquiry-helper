// 승인 화면 서버 (이 PC 안에서만 접속: http://127.0.0.1:3939)
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, loadConfig } from './paths.mjs';
import { ensureChrome, getPage } from './browser.mjs';
import * as core from './core.mjs';
import * as fu from './followup.mjs';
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
  return s;
}
function hubStatus() {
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
    if (req.method === 'POST' && url.pathname === '/api/track') { fu.trackAll(); return send(res, 200, { ok: true }); }
    if (req.method === 'POST' && url.pathname === '/api/scan') { core.scan(); return send(res, 200, { ok: true }); }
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
      setTimeout(() => process.exit(0), 300);
      return;
    }
    if (req.method === 'POST' && m) {
      const [, id, action] = m;
      const body = await readBody(req);
      if (action === 'approve') return send(res, 200, { ok: true, messages: await core.approve(id, body) });
      if (action === 'skip') { core.skip(id); return send(res, 200, { ok: true }); }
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
    await ensureChrome([cfg.lawtalkInquiryUrl, cfg.chatSpaceUrl, appUrl]);
    if (!MANAGED) await focusApp();
    core.scan();
  } catch (e) {
    console.error('크롬 시작 실패:', e.message);
  }
  // 답변 진행 상황(스레드) 확인: 처음 1분 뒤, 그 뒤 trackMinutes 마다 (새 문의 확인 중이면 다음으로)
  // 두 확인은 같은 구글챗 화면을 쓰므로 서로 겹치지 않게 (하나가 돌고 있으면 이번 차례는 건너뜀), 시작 시점도 30초 어긋나게
  const track = () => { if (!core.isBusy()) fu.trackAll().catch((e) => console.error('진행 확인 실패:', e.message)); };
  setTimeout(() => { track(); setInterval(track, (cfg.trackMinutes || 10) * 60 * 1000); }, 30 * 1000);
  if (cfg.autoScanMinutes > 0) {
    setInterval(() => { if (!fu.isTracking()) core.scan(); }, cfg.autoScanMinutes * 60 * 1000);
    console.log(`${cfg.autoScanMinutes}분마다 새 문의를 자동 확인합니다.`);
  }
  // 30분마다 GitHub 업데이트 확인 → 새 버전이면 (작업 중이 아닐 때) 받아서 재시작
  setInterval(() => {
    if (busy()) return;
    const r = checkForUpdate();
    if (r.updated) {
      console.log(`업데이트 적용: ${r.message} → 재시작`);
      restartSelf();
    }
  }, 30 * 60 * 1000);
});

function restartSelf() {
  server.close();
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
