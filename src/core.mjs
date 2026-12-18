// 수집 → 중복확인 → 분류 → 초안 생성, 그리고 승인 시 게시/발송
import * as lawtalk from './lawtalk.mjs';
import * as gchat from './gchat.mjs';
import * as gpt from './gpt.mjs';
import * as store from './store.mjs';
import { loadConfig } from './paths.mjs';
import * as duty from './duty.mjs';
import { readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CLOSED = new Set(['auto_closed', 'closed', 'blocked']);

// ---------- 시간 표시 (한국시간) ----------
const WD = ['일', '월', '화', '수', '목', '금', '토'];
function kstParts(d) {
  const k = new Date(d.getTime() + 9 * 3600 * 1000);
  return { y: k.getUTCFullYear(), mo: k.getUTCMonth() + 1, da: k.getUTCDate(), h: k.getUTCHours(), mi: k.getUTCMinutes(), wd: WD[k.getUTCDay()] };
}
export function fmtKst(iso, withWeekday = false) {
  const p = kstParts(new Date(iso));
  const ampm = p.h < 12 ? '오전' : '오후';
  const h12 = p.h % 12 === 0 ? 12 : p.h % 12;
  const date = `${p.y}. ${p.mo}. ${p.da}.${withWeekday ? ` (${p.wd})` : ''}`;
  return `${date} ${ampm} ${h12}:${String(p.mi).padStart(2, '0')}`;
}
// 주말·공휴일 접수 시간대 (한국시간). config.weekendNotice=false 면 끔
//  - 주말: 금 18:00 ~ 토 18:00
//  - 공휴일(승인 화면에서 날짜 입력): 공휴일 전날 18:00 ~ 공휴일 18:00
export function offKind(iso) {
  if (loadConfig().weekendNotice === false) return null;
  const p = kstParts(new Date(iso));
  if ((p.wd === '금' && p.h >= 18) || (p.wd === '토' && p.h < 18)) return '주말';
  const ymd = (q) => `${q.y}-${String(q.mo).padStart(2, '0')}-${String(q.da).padStart(2, '0')}`;
  const hol = new Set(store.load().holidays || []);
  const next = kstParts(new Date(new Date(iso).getTime() + 86400000));
  if ((p.h < 18 && hol.has(ymd(p))) || (p.h >= 18 && hol.has(ymd(next)))) return '공휴일';
  return null;
}
export const isWeekendWindow = (iso) => !!offKind(iso);
// 안내만 보내는 시간대 다음부터 다음 평일 9시 전까지: 평소처럼 배정하되 '다음 평일에 답변' 안내
//  - 토 18:00 ~ 월 09:00 → '월요일'
//  - 공휴일 18:00 ~ 다음 평일 09:00 → '휴일 다음 평일'
export function answerLater(iso) {
  if (loadConfig().weekendNotice === false || offKind(iso)) return null;
  const hol = new Set(store.load().holidays || []);
  const ymd = (q) => `${q.y}-${String(q.mo).padStart(2, '0')}-${String(q.da).padStart(2, '0')}`;
  const p = kstParts(new Date(iso));
  const off = (q) => q.wd === '토' || q.wd === '일' || hol.has(ymd(q));
  const prev = kstParts(new Date(new Date(iso).getTime() - 86400000));
  const inOff = (off(p) && (p.h >= 18 || off(prev))) || (!off(p) && p.h < 9 && off(prev));
  if (!inOff) return null;
  let t = new Date(iso).getTime();
  for (let k = 0; k < 14 && off(kstParts(new Date(t))); k++) t += 86400000;
  return kstParts(new Date(t)).wd === '월' ? '월요일' : '휴일 다음 평일';
}
// 이름이 한 글자이거나 기호뿐이면(예: "주", "민", ".") 다른 사람과 겹치기 쉬워 이름만으로 중복을 의심하지 않음
export const weakName = (name) => String(name || '').replace(/[^가-힣a-zA-Z]/g, '').length < 2;

// 같은 이름·같은 질문이 먼저 들어와 있으면 거름 후보 '중복질문' (변호사님께 안 보냄, 당번 확인 후 안내 없이 끝냄)
function markDup(it) {
  if (!it.dupOf || it.weekend || loadConfig().filterQuestions === false) return;
  it.filter = '중복질문';
  it.filterReason = `같은 이름으로 같은 질문이 ${fmtKst(it.dupOf.at)}에 먼저 들어와 있어요`;
}

// 같은 질문인지: 띄어쓰기·문장부호를 빼고 두 글자씩 쪼개 비교 (복사해 다시 올린 글, 몇 글자 고친 글은 같다고 봄)
export function sameQuestion(a, b) {
  const norm = (t) => String(t || '').replace(/[\s\p{P}\p{S}]+/gu, '');
  const x = norm(a), y = norm(b);
  if (x.length < 10 || y.length < 10) return false;
  if (x === y) return true;
  const grams = (t) => { const m = new Map(); for (let i = 0; i < t.length - 1; i++) { const g = t.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const gx = grams(x), gy = grams(y);
  let both = 0;
  for (const [g, n] of gx) both += Math.min(n, gy.get(g) || 0);
  return (2 * both) / (x.length - 1 + y.length - 1) >= 0.85;
}

export function deadlineIso(receivedIso) {
  const cfg = loadConfig();
  return new Date(new Date(receivedIso).getTime() + cfg.postWindowHours * 3600 * 1000).toISOString();
}

// ---------- 상태 ----------
let notifier = null; // 법승도우미 연동 모드에서 새 문의 알림 팝업
export function setNotifier(fn) { notifier = fn; }
export function notify(title, body) { if (notifier) try { notifier(title, body); } catch {} }

// 로그인 풀림·GPT 실패 같은 '사람이 손봐야 하는 문제'. 풀리면 자동으로 지워지고, 알림은 같은 문제당 1시간에 한 번
// 문제별 원인과 팀장님이 할 일 (화면·알림에 그대로 보여줌)
export const PROBLEM_GUIDE = {
  google: {
    title: '구글 로그인이 풀렸어요',
    solved: '구글 로그인 다시 됨',
    cause: '회사 구글 계정은 보안 설정 때문에 하루 1~2번 저절로 로그아웃돼요. 프로그램 고장이 아니에요.',
    fix: ['작업 표시줄에서 전용 크롬 창(로톡·구글챗이 열린 크롬)을 엽니다.', '구글챗 탭에서 이 PC 담당자의 사무실 구글 계정으로 다시 로그인합니다.', '끝! 2분 안에 밀린 일을 자동으로 이어서 합니다. 이 빨간 상자가 사라지면 정상이에요.'],
  },
  lawtalk: {
    title: '로톡 로그인이 풀렸어요',
    solved: '로톡 로그인 다시 됨',
    cause: '로톡 매니저 로그인이 만료됐어요.',
    fix: ['전용 크롬 창에서 로톡 탭을 엽니다.', '로톡 매니저에 다시 로그인합니다.', '2분 안에 자동으로 이어서 합니다.'],
  },
  gpt: {
    title: 'GPT(ChatGPT)가 응답하지 않아요',
    solved: 'GPT 다시 응답함',
    cause: 'ChatGPT 사용량 한도에 걸렸거나, ChatGPT 로그인이 풀렸거나, 인터넷이 잠깐 끊겼을 수 있어요.',
    fix: ['15분마다 저절로 다시 시도하니 먼저 기다려 주세요.', '몇 시간째 계속되면: 모듈\\로톡문의\\설치.bat 을 실행해 ChatGPT 로그인 단계를 다시 해 주세요.', '그래도 안 되면 이승철 차장에게 알려 주세요.'],
  },
  chrome: {
    title: '전용 크롬이 열리지 않아요',
    solved: '전용 크롬 다시 연결됨',
    cause: '전용 크롬이 멈췄거나, 같은 크롬 창이 두 개 열려 있을 수 있어요.',
    fix: ['열려 있는 전용 크롬 창을 모두 닫습니다.', '법승도우미에서 로톡 빠른문의 스위치를 껐다가 다시 켭니다.', '그래도 안 되면 컴퓨터를 다시 시작해 주세요.'],
  },
};
const problems = {}; // key -> { since }
const alerted = {};
export function setProblem(key) {
  const g = PROBLEM_GUIDE[key];
  if (!problems[key]) { problems[key] = { since: new Date().toISOString() }; logEvent(`⚠ ${g.title}`, 'warn'); }
  if (notifier && (!alerted[key] || Date.now() - alerted[key] > 3600000)) {
    alerted[key] = Date.now();
    try { notifier(`로톡 빠른문의: ${g.title}`, `${g.fix[0]} ${g.fix[1] || ''}`); } catch {}
  }
}
export function clearProblem(key) {
  if (problems[key]) logEvent(`✔ 해결됨: ${PROBLEM_GUIDE[key].solved} → 다시 정상 작동`, 'ok');
  delete problems[key]; delete alerted[key];
}
export const listProblems = () => Object.entries(problems).map(([key, p]) => ({ key, since: p.since, ...PROBLEM_GUIDE[key] }));
const isLogin = (msg) => /로그인/.test(msg || '');
function problemFrom(msg) {
  if (/구글/.test(msg) && isLogin(msg)) return 'google';
  if (/로톡/.test(msg) && isLogin(msg)) return 'lawtalk';
  if (/GPT|Codex/i.test(msg)) return 'gpt';
  if (/전용 크롬|크롬을 찾을 수|ECONNREFUSED|connectOverCDP|Target page, context or browser has been closed/i.test(msg)) return 'chrome';
  return null;
}
export function noteFailure(msg) { const p = problemFrom(msg); if (p) setProblem(p); return !!p; }

// ---------- 활동 기록 (팀장님이 프로그램이 뭘 했는지 볼 수 있게) ----------
// 3대 운영: 공유 폴더의 활동기록.txt 를 다 같이 봄 (쓰는 건 당번만)
const eventFile = () => join(duty.stateDir(), '활동기록.txt');
function readEvents() {
  try {
    return readFileSync(eventFile(), 'utf8').trim().split('\n').slice(-300).map((l) => { const [at, kind, ...r] = l.split('\t'); return { at, kind, text: r.join('\t') }; }).filter((e) => e.text);
  } catch { return []; }
}
// 활동 기록은 하루(24시간)만 보관
const DAY = 86400000;
const dayAgo = () => new Date(Date.now() - DAY).toISOString();
let lastTrim = 0;
function trimEvents() {
  const cut = dayAgo();
  if (!duty.isActive() || Date.now() - lastTrim < 3600000) return;
  lastTrim = Date.now();
  try {
    const lines = readFileSync(eventFile(), 'utf8').split('\n').filter((l) => l && l.split('\t')[0] >= cut);
    writeFileSync(eventFile(), lines.length ? lines.join('\n') + '\n' : '', 'utf8');
  } catch {}
}
export function logEvent(text, kind = 'info') {
  const e = { at: new Date().toISOString(), kind, text };
  try { appendFileSync(eventFile(), `${e.at}\t${kind}\t${text.replace(/\n/g, ' ')}\n`, 'utf8'); } catch {}
  trimEvents();
}
let nowDoing = '';
export function setDoing(text) { nowDoing = text || ''; }

// ---------- 순번 (빠진 변호사님은 건너뜀) ----------
export function rotationOrder(cfg = loadConfig(), st = store.load()) {
  const n = cfg.lawyers.length;
  const off = new Set(st.absent || []);
  const out = [];
  for (let k = 0; k < n; k++) { const i = (st.nextLawyerIndex + k) % n; if (!off.has(cfg.lawyers[i].name)) out.push(i); }
  return out;
}
// 승인 화면의 설정: 빠진 변호사님, 다음 순번, 공휴일
export function saveSettings({ absent, nextLawyer, holidays }) {
  const cfg = loadConfig();
  const st = store.load();
  if (Array.isArray(absent)) st.absent = absent.filter((n) => cfg.lawyers.some((l) => l.name === n));
  if (nextLawyer) { const i = cfg.lawyers.findIndex((l) => l.name === nextLawyer); if (i >= 0) st.nextLawyerIndex = i; }
  if (Array.isArray(holidays)) st.holidays = [...new Set(holidays.map((h) => String(h).trim()).filter((h) => /^\d{4}-\d{2}-\d{2}$/.test(h)))].sort();
  store.save(st);
}

// 법승도우미 카드에 보여줄 요약
export function hubStatus(version, extra = {}) {
  const s = snapshot();
  const newCount = s.items.filter((i) => ['ready', 'error'].includes(i.state)).length;
  const pending = newCount + (extra.todo || 0);
  const badges = [];
  for (const p of s.problems) badges.push({ text: p.title, cls: 'warn' });
  if (s.lastError && !s.problems.length) badges.push({ text: '확인 중 오류가 있어요', cls: 'warn' });
  badges.push(newCount ? { text: `새 문의 처리 대기 ${newCount}건`, cls: 'warn' } : { text: '새 문의 처리 대기 없음', cls: 'ok' });
  if (s.lastScan) {
    const k = new Date(new Date(s.lastScan).getTime() + 9 * 3600 * 1000);
    badges.push({ text: `마지막 확인 ${String(k.getUTCHours()).padStart(2, '0')}:${String(k.getUTCMinutes()).padStart(2, '0')}` });
  }
  badges.push({ text: `다음 순번 ${s.nextLawyer}` });
  if (s.nowDoing) badges.push({ text: `지금: ${s.nowDoing.slice(0, 28)}` });
  return { version, idle: !isBusy() && !extra.busy, pending, badges };
}

let scanning = false;
let lastScan = null;
let lastError = null;
const progress = [];
function note(msg) {
  progress.push(`${new Date().toLocaleTimeString('ko-KR')} ${msg}`);
  if (progress.length > 30) progress.shift();
  nowDoing = msg;
}

export function snapshot() {
  const cfg = loadConfig();
  const st = store.load();
  const items = Object.values(st.items).filter((i) => i.state !== 'existing');
  // 대기 중인 B/C 문의에 접수 순서대로 순번 배정 제안
  const pending = items
    .filter((i) => i.state === 'ready' && i.category !== 'A' && !i.posted)
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  const order = rotationOrder(cfg, st);
  pending.forEach((it, k) => {
    it.suggestedLawyer = order.length ? cfg.lawyers[order[k % order.length]].name : '';
  });
  items.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  return {
    scanning, lastScan, lastError, progress: progress.slice(-8), nowDoing, events: (trimEvents(), readEvents().filter((e) => e.at >= dayAgo()).reverse()),
    nextLawyer: order.length ? cfg.lawyers[order[0]].name : '(모두 빠짐)',
    lawyers: cfg.lawyers.map((l) => l.name),
    absent: st.absent || [], holidays: st.holidays || [], problems: listProblems(),
    items: items.map((i) => ({ ...i, receivedText: fmtKst(i.receivedAt), deadlineText: fmtKst(i.deadline, true) })),
  };
}

// ---------- 수집 ----------
export async function scan() {
  if (scanning) return;
  scanning = true;
  lastError = null;
  try {
    note('로톡 문의 목록 확인 중');
    const chats = await lawtalk.listChats();
    clearProblem('lawtalk');
    const st = store.load();
    const firstRun = Object.keys(st.items).length === 0;

    // 이미 처리한 문의에 의뢰인 추가 메시지가 왔는지 표시
    for (const c of chats) {
      const it = st.items[c.id];
      // [확인함]을 누른 메시지(followupSeen)까지는 다시 띄우지 않음 → 그 뒤에 새 메시지가 오면 다시 표시
      if (it && it.state === 'done' && c.lastMessage?.senderType === 'user' && it.doneAt && c.lastMessage.createdAt > it.doneAt && c.lastMessage.createdAt > (it.followupSeen || '')) {
        it.followup = { at: c.lastMessage.createdAt, preview: (c.lastMessage.content || '').slice(0, 80) };
      }
      // 승인 대기 중인데 로톡에서 직접 응대한 경우 알려줌
      const handNote = '로톡에서 이미 변호사 메시지가 나갔습니다 (직접 응대된 것 같습니다)';
      if (it && it.state === 'ready' && !it.messaged && c.lawyerMessageCount > 0 && !(it.dupNotes || []).includes(handNote)) {
        it.dupNotes = [...(it.dupNotes || []), handNote];
      }
    }

    const fresh = chats.filter((c) => !st.items[c.id] && !CLOSED.has(c.status));
    let spaceNames = null;

    for (const c of fresh) {
      const name = c.client?.name || '(이름없음)';
      // 이미 변호사 메시지가 있는 상담 = 프로그램 도입 전에 처리된 것으로 보고 건너뜀
      if (c.lawyerMessageCount > 0) {
        st.items[c.id] = { id: c.id, client: name, state: 'existing', receivedAt: c.createdAt };
        continue;
      }
      note(`${name} 문의 읽는 중`);
      const msgs = await lawtalk.getMessages(c.id);
      const content = msgs.filter((m) => m.senderType === 'user' && !m.isDeleted && m.contentType === 'text').map((m) => m.content.trim()).join('\n\n');

      // 중복 확인: 같은 이름의 다른 로톡 상담 / 스페이스에 이미 올라간 이름
      const dupNotes = [];
      const same = (await lawtalk.findByClientName(name)).filter((x) => x.id !== c.id);
      if (same.length && !weakName(name)) dupNotes.push(`로톡에 같은 이름의 다른 상담 ${same.length}건 있음`);
      // 같은 이름 + 같은 질문(거의 같은 글)이 먼저 들어와 있으면 → 거름 후보 '중복질문'
      let dupOf = null;
      for (const x of same.filter((x) => (x.createdAt || '') < (c.createdAt || '9')).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')).slice(0, 3)) {
        const prev = st.items[x.id]?.content || (await lawtalk.getMessages(x.id).catch(() => [])).filter((m) => m.senderType === 'user' && !m.isDeleted && m.contentType === 'text').map((m) => m.content.trim()).join('\n\n');
        if (sameQuestion(content, prev)) { dupOf = x; break; }
      }
      if (!weakName(name) && Object.values(st.items).some((i) => i.client === name && i.id !== c.id && i.state === 'done')) dupNotes.push('이 프로그램에서 같은 이름을 처리한 기록 있음');
      let spaceCheckPending = false;
      try {
        if (!spaceNames) { note('스페이스 기존 글 확인 중'); spaceNames = await gchat.recentClientNames(); clearProblem('google'); }
        if (spaceNames.includes(name) && !weakName(name)) dupNotes.push('스페이스에 같은 이름의 글이 이미 있음');
      } catch (e) {
        // 로그인 풀림이면 '나중에 다시 확인'으로 두고, 로그인되면 자동 진행 때 다시 확인
        if (noteFailure(e.message) && isLogin(e.message)) spaceCheckPending = true;
        else dupNotes.push(`스페이스 확인 실패: ${e.message}`);
      }

      const item = {
        id: c.id, client: name, content, receivedAt: c.createdAt, deadline: deadlineIso(c.createdAt),
        state: 'new', dupNotes, dupOf: dupOf ? { id: dupOf.id, at: dupOf.createdAt } : undefined, posted: false, messaged: false, weekend: isWeekendWindow(c.createdAt), offKind: offKind(c.createdAt), later: answerLater(c.createdAt), autoEligible: true, spaceCheckPending,
      };
      st.items[c.id] = item;
      store.save(st);

      try {
        note(`${name} 분류 중 (GPT)`);
        const cls = await gpt.classify(name, content);
        Object.assign(item, { category: cls.category, fields: cls.fields, reason: cls.reason, summary: cls.summary });
        if (cls.filter && cls.filter !== 'none' && !item.weekend && loadConfig().filterQuestions !== false) { item.filter = cls.filter; item.filterReason = cls.filterReason; }
        markDup(item);
        item.post = gpt.buildSpacePost({ 시작: fmtKst(item.receivedAt), 마감: fmtKst(item.deadline, true), 의뢰인: name, 문의내용: content });
        if (item.filter) {
          note(`${name} 거름 후보(${item.filter}) → 안내 문구 작성 중 (GPT)`);
          item.message = item.filter === '중복질문' ? '' : await gpt.draftFilterMessage(name, content, cls.category); // 중복질문은 안내 없이 끝냄
        } else if (item.weekend) {
          note(`${name} ${item.offKind} 접수 → ${item.offKind} 안내 문구 작성 중 (GPT)`);
          item.message = await gpt.draftWeekendMessage(name, content, item.offKind, cls.category);
        } else if (cls.category === 'B' && loadConfig().bNeedsChoice !== false) {
          // B: 당번이 고름. 어느 쪽을 골라도 바로 되게 중간 안내 문구와 A 답변 초안을 같이 만들어 둠
          note(`${name} B유형 → 중간 안내 문구와 직접 답변 초안을 같이 작성 중 (GPT)`);
          const [msg, aDraft] = await Promise.all([
            gpt.draftInterimMessage(name, content, item.later),
            gpt.draftAnswerA(name, content).catch(() => null),
          ]);
          item.message = msg;
          if (aDraft) item.aDraft = aDraft;
        } else if (cls.category !== 'A') {
          note(`${name} 중간 안내 문구 작성 중 (GPT)`);
          item.message = await gpt.draftInterimMessage(name, content, item.later);
        }
        item.state = 'ready';
        clearProblem('gpt');
        logEvent(item.filter ? `새 문의: ${name} → 거름 후보 (${item.filter}) — 당번이 확인 후 [거름 안내 보내기] 또는 [변호사님께 전달]` : `새 문의: ${name} → ${item.weekend ? `${item.offKind} 접수` : `${cls.category}유형`} (${(cls.fields || []).join('·') || '분류 완료'})`, item.filter ? 'warn' : 'info');
      } catch (e) {
        item.state = 'error';
        item.error = e.message;
        logEvent(`새 문의: ${name} → GPT 분류 실패 (15분 뒤 다시 시도)`, 'warn');
        item.gptTries = 1; item.gptTriedAt = new Date().toISOString();
        noteFailure(e.message);
      }
      store.save(st);
    }
    // GPT 실패로 멈춘 문의는 15분마다 다시 시도 (최대 8번) → 되면 자동 진행으로
    for (const it of Object.values(st.items)) {
      if (it.state === 'error' && it.autoEligible && (it.gptTries || 0) < 8 && Date.now() - new Date(it.gptTriedAt || 0).getTime() > 15 * 60000) {
        note(`${it.client} GPT 다시 시도`);
        await regenerate(it.id);
        const cur = store.load().items[it.id];
        if (cur) { cur.gptTries = (it.gptTries || 0) + 1; cur.gptTriedAt = new Date().toISOString(); st.items[it.id] = cur; store.save(st); }
        if (cur?.state === 'ready') clearProblem('gpt'); else if (cur?.error) noteFailure(cur.error);
      }
    }
    // 끝난 지 하루 지난 문의는 내용을 지움 (공유 드라이브에는 프로그램에 꼭 필요한 것만)
    pruneOld(st);
    store.save(st);
    lastScan = new Date().toISOString();
    const nNew = fresh.filter((c) => st.items[c.id].state !== 'existing').length;
    // 자동 진행: 중복 의심·오류가 없는 문의는 승인 없이 스페이스 등록·중간 안내까지
    const auto = await autoProcess();
    if (notifier && (auto.done.length || auto.held.length)) {
      const lines = [...auto.done, ...auto.held.map((h) => `확인 필요: ${h}`)];
      const title = auto.held.length ? `로톡 문의: 확인이 필요한 문의 ${auto.held.length}건` : `새 로톡 문의 ${auto.done.length}건 자동 처리`;
      try { notifier(title, lines.join('\n').slice(0, 250) || '법승도우미 → 로톡 빠른문의 [화면 보기]'); } catch {}
    }
    note(firstRun ? `첫 확인 완료: 새 문의 ${nNew}건 (기존 처리분은 제외)` : `확인 완료: 새 문의 ${nNew}건`);
    nowDoing = '';
  } catch (e) {
    lastError = e.message;
    noteFailure(e.message);
    note(`오류: ${e.message}`);
  } finally {
    scanning = false;
  }
}

// ---------- 자동 진행 ----------
// config.autoApprove (기본 켜짐). 한 문의당 한 번만 시도하고, 실패하거나 확인이 필요하면 승인 화면에 남김.
export function autoBlock(it, cfg = loadConfig()) {
  if (it.filter) return `거름 후보 (${it.filter}: ${it.filterReason || ''}) — 확인 후 ${it.filter === '중복질문' ? '[중복으로 끝내기]' : '[거름 안내 보내기]'} 또는 [변호사님께 전달]을 눌러 주세요`;
  if ((it.dupNotes || []).length) return `중복 의심 (${it.dupNotes.join(' / ')})`;
  if (!it.category) return '분류 안 됨';
  const minLeft = cfg.autoMinHoursLeft ?? 12;
  if (!it.weekend && it.category !== 'A' && it.deadline && new Date(it.deadline).getTime() - Date.now() < minLeft * 3600000) return `게재 마감까지 ${minLeft}시간도 안 남음 (배정할지 직접 판단해 주세요)`;
  if (!it.weekend && it.category === 'B' && cfg.bNeedsChoice !== false) return 'B유형 (회생·파산 + 다른 법률) — [변호사님께 전달] 또는 [직접 답변] 중 골라 주세요';
  if (it.weekend || it.category !== 'A') {
    if (!it.message?.trim()) return '안내 문구 없음';
    if (!it.weekend && !it.post?.trim()) return '스페이스 글 없음';
  }
  return null;
}
// 거름 후보를 당번이 '변호사님께 전달'로 바꿈 → 중간 안내 문구를 새로 쓰고 바로 자동 진행 (순번 배정·스페이스 등록)
export async function unfilter(id) {
  let st = store.load();
  let it = st.items[id];
  if (!it || it.state === 'done') throw new Error('이미 처리된 문의입니다.');
  const was = it.filter;
  const msg = await gpt.draftInterimMessage(it.client, it.content, it.later);
  st = store.load(); it = st.items[id];
  it.message = msg;
  it.filterOverridden = was; delete it.filter; delete it.filterReason;
  delete it.autoTried; delete it.autoHeld; it.autoEligible = true;
  if (it.message) it.state = 'ready';
  store.save(st);
  logEvent(`${it.client}: 거름 후보였지만 당번이 '변호사님께 전달'로 바꿈`, 'info');
  const r = await autoProcess();
  return r.done.length ? r.done : r.held.length ? r.held : ['변호사님께 전달하도록 바꿨습니다.'];
}

// 끝난 문의는 하루 뒤 내용을 모두 지우고 "처리함" 표시(번호)만 남김. 번호까지 지우면 로톡 목록에 다시 보일 때
// 새 문의로 착각할 수 있어서. 표시는 60일 뒤 지움. (답변·문의 원문은 로톡에 다 남아 있음)
export function pruneOld(st, now = Date.now()) {
  const cfg = loadConfig();
  const day = new Date(now - 86400000).toISOString();
  const keepMark = new Date(now - 60 * 86400000).toISOString();
  const trackEnd = (cfg.trackDays || 7) * 86400000;
  let n = 0;
  for (const [id, it] of Object.entries(st.items)) {
    if (it.state === 'existing') {
      if ((it.receivedAt || '') < keepMark && (it.prunedAt || it.receivedAt || '') < keepMark) delete st.items[id];
      continue;
    }
    const t = it.track;
    const trackOver = !t || t.stage === 'finished' || t.dismissed || (it.doneAt && now - new Date(it.doneAt).getTime() > trackEnd);
    const closed = it.state === 'skipped' || (it.state === 'done' && trackOver);
    const closedAt = t?.finishedAt || it.doneAt || it.receivedAt || '';
    if (closed && closedAt < day) {
      st.items[id] = { id, state: 'existing', receivedAt: it.receivedAt, prunedAt: new Date(now).toISOString() };
      n++;
    }
  }
  return n;
}

async function autoProcess() {
  const cfg = loadConfig();
  const res = { done: [], held: [] };
  if (cfg.autoApprove === false) return res;
  const ids = Object.values(store.load().items)
    .filter((i) => i.state === 'ready' && i.autoEligible && !i.autoTried && !(i.autoRetryAt && i.autoRetryAt > new Date().toISOString()))
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
    .map((i) => i.id);
  let spaceNames = null;
  for (const id of ids) {
    let st = store.load();
    const it = st.items[id];
    // 로그인 풀림 때 못 한 스페이스 중복 확인부터 (아직 안 되면 다음 확인 때 다시)
    if (it.spaceCheckPending) {
      try { spaceNames ||= await gchat.recentClientNames(); clearProblem('google'); }
      catch (e) { noteFailure(e.message); note(`${it.client}: 구글 로그인 기다리는 중`); continue; }
      st = store.load();
      const cur = st.items[id];
      if (spaceNames.includes(cur.client) && !weakName(cur.client)) cur.dupNotes = [...(cur.dupNotes || []), '스페이스에 같은 이름의 글이 이미 있음'];
      delete cur.spaceCheckPending;
      store.save(st);
      Object.assign(it, cur);
    }
    const why = autoBlock(it, cfg);
    if (why) { it.autoTried = new Date().toISOString(); it.autoHeld = why; store.save(st); res.held.push(`${it.client} - ${why}`); note(`${it.client}: 자동 진행 안 함 (${why})`); logEvent(`${it.client}: 자동으로 올리지 않고 멈춤 — ${why} → [처리 대기]에서 확인 후 [승인 후 진행]`, 'warn'); continue; }
    const order = rotationOrder(cfg, st);
    if (!order.length && !it.weekend && it.category !== 'A') { it.autoTried = new Date().toISOString(); it.autoHeld = '배정할 수 있는 변호사님이 없음 (모두 빠짐)'; store.save(st); res.held.push(`${it.client} - ${it.autoHeld}`); continue; }
    it.autoTried = new Date().toISOString();
    store.save(st);
    const lawyer = order.length ? cfg.lawyers[order[0]].name : '';
    // 다시 시도할 때: 지난번에 글은 올라갔는데 확인만 못 했거나, 당번이 직접 올렸으면 두 번 올리지 않게
    // (짧은 이름은 다른 사람 글을 내 글로 착각할 수 있어 이 확인을 하지 않음)
    if (it.autoFails && !it.posted && !it.weekend && it.category !== 'A' && !weakName(it.client)) {
      try {
        spaceNames ||= await gchat.recentClientNames();
        if (spaceNames.includes(it.client)) {
          st = store.load(); st.items[id].posted = new Date().toISOString(); st.items[id].postFound = true; store.save(st);
          logEvent(`${it.client}: 스페이스에 이미 글이 있어 다시 올리지 않고 이어서 진행해요`, 'info');
        }
      } catch { /* 확인 못 하면 아래 올리기에서 같은 오류로 처리 */ }
    }
    try {
      note(`${it.client} 자동 진행 중`);
      await approve(id, { category: it.category, lawyer, doPost: true, doMessage: true });
      st = store.load();
      st.items[id].auto = true;
      store.save(st);
      res.done.push(it.weekend ? `${it.client}: ${it.offKind || '주말'} 안내 발송` : it.category === 'A' ? `${it.client}: A유형 (당번 직접 답변)` : `${it.client} → ${lawyer} 변호사 배정·안내 완료`);
      logEvent(it.weekend ? `${it.client}: ${it.offKind || '주말'} 안내 메시지 보냄 (스페이스에는 안 올림)` : it.category === 'A' ? `${it.client}: A유형 → 당번 직접 답변 (답변 초안은 [답변 진행]에)` : `${it.client}: 구글챗에 @${lawyer} 변호사님 태그로 올림 + 로톡 중간 안내 보냄`, 'ok');
    } catch (e) {
      if (noteFailure(e.message) && isLogin(e.message)) {
        // 로그인 풀림: 다시 로그인하면 다음 확인 때 남은 단계부터 자동으로 이어서
        st = store.load(); delete st.items[id].autoTried; store.save(st);
        note(`${it.client}: 로그인 기다리는 중 (로그인하면 이어서 진행)`);
      } else {
        // 일시적인 실패(화면이 늦게 뜸 등)는 3분 뒤 다시, 모두 3번까지. 그래도 안 되면 승인 대기로
        st = store.load();
        const cur = st.items[id];
        cur.autoFails = (cur.autoFails || 0) + 1;
        if (cur.autoFails < 3) {
          delete cur.autoTried;
          cur.autoRetryAt = new Date(Date.now() + 3 * 60000).toISOString();
          note(`${it.client}: 자동 진행 실패 → 3분 뒤 다시 시도 (${cur.autoFails}/3)`);
          logEvent(`${it.client}: 올리기 실패 → 3분 뒤 다시 시도 (${cur.autoFails}/3)`, 'warn');
        } else {
          cur.autoHeld = `자동 진행 3번 실패: ${e.message}`;
          logEvent(`${it.client}: 3번 시도했지만 실패 → [처리 대기]에서 확인 후 [승인 후 진행]`, 'warn');
          res.held.push(`${it.client} - 자동 진행 3번 실패: ${e.message}`);
        }
        store.save(st);
      }
    }
  }
  return res;
}

// ---------- 승인 처리 ----------
// 실패하면 이유를 카드에 남기고(다시 승인 가능), 이미 끝난 단계는 다시 하지 않는다.
let approving = 0;
export const isBusy = () => scanning || approving > 0;

export async function approve(id, opts) {
  approving++;
  try {
    const r = await approveInner(id, opts);
    const st = store.load();
    if (st.items[id]) { delete st.items[id].error; store.save(st); }
    return r;
  } catch (e) {
    const st = store.load();
    if (st.items[id]) {
      const done = [st.items[id].posted && '스페이스 등록 완료', st.items[id].messaged && '로톡 안내 완료'].filter(Boolean).join(', ');
      st.items[id].error = `승인 진행 중 멈춤: ${e.message}${done ? ` (이미 끝난 단계: ${done})` : ''}`;
      store.save(st);
    }
    throw e;
  } finally {
    approving--;
  }
}

async function approveInner(id, { category, lawyer, post, message, doPost, doMessage }) {
  const cfg = loadConfig();
  const st = store.load();
  const it = st.items[id];
  if (!it) throw new Error('문의를 찾을 수 없습니다.');
  it.category = category || it.category;
  const result = [];

  // 거름(서면 작성 요청·실행 요구): 변호사님께 전달하지 않고 안내 메시지만 (당번이 확인 후)
  // 같은 이름·같은 질문: 의뢰인에게 아무것도 안 보내고 끝냄
  if (it.filter === '중복질문') {
    it.state = 'done';
    it.doneAt = new Date().toISOString();
    it.lawyer = '거름 (중복질문, 안내 없음)';
    delete it.autoHeld;
    store.save(st);
    logEvent(`${it.client}: 같은 질문이 먼저 들어와 있어 중복으로 끝냄 (변호사님께 전달·안내 없음)`, 'ok');
    return ['중복 질문으로 끝냈습니다. (변호사님께 전달·로톡 안내 없음)'];
  }
  if (it.filter) {
    if (message) it.message = message;
    if (!it.messaged) {
      if (!it.message?.trim()) throw new Error('거름 안내 문구가 비어 있습니다. [문구 다시 쓰기]를 누르거나 직접 입력해 주세요.');
      await lawtalk.sendMessage(id, it.message);
      it.messaged = new Date().toISOString();
    }
    it.state = 'done';
    it.doneAt = new Date().toISOString();
    it.lawyer = `거름 (${it.filter}, 안내만)`;
    delete it.autoHeld;
    store.save(st);
    store.log({ at: fmtKst(it.doneAt), client: it.client, category: it.category, fields: (it.fields || []).join('/'), lawyer: it.lawyer, posted: '-', messaged: 'O', receivedAt: fmtKst(it.receivedAt), deadline: fmtKst(it.deadline, true), chatId: id, note: `거름: ${it.filterReason || ''}` });
    logEvent(`${it.client}: 거름 안내 메시지 보냄 (${it.filter}, 변호사님께 전달 안 함)`, 'ok');
    return ['거름 안내 메시지를 로톡에 보냈습니다. (변호사님께 전달 안 함)'];
  }

  // 주말 접수: 스페이스 등록·배정 없이 주말 안내 메시지만
  if (it.weekend) {
    if (message) it.message = message;
    if (!it.messaged) {
      if (!it.message?.trim()) throw new Error('주말 안내 문구가 비어 있습니다. [문구 다시 쓰기]를 누르거나 직접 입력해 주세요.');
      await lawtalk.sendMessage(id, it.message);
      it.messaged = new Date().toISOString();
    }
    it.state = 'done';
    it.doneAt = new Date().toISOString();
    it.lawyer = `${it.offKind || '주말'} 접수 (안내만)`;
    store.save(st);
    store.log({ at: fmtKst(it.doneAt), client: it.client, category: it.category, fields: (it.fields || []).join('/'), lawyer: it.lawyer, posted: '-', messaged: 'O', receivedAt: fmtKst(it.receivedAt), deadline: fmtKst(it.deadline, true), chatId: id, note: '주말 접수 안내 발송' });
    return ['주말 접수 안내 메시지를 로톡에 보냈습니다. (스페이스 등록 없음)'];
  }

  if (it.category === 'A') {
    it.state = 'done';
    it.doneAt = new Date().toISOString();
    it.lawyer = `${duty.myName() ? duty.label(duty.myName()) : '당번'} (직접 답변)`;
    it.track = { stage: 'drafting' }; // 답변 초안은 진행 확인 때 GPT가 만듦
    store.save(st);
    store.log({ at: fmtKst(it.doneAt), client: it.client, category: 'A', fields: (it.fields || []).join('/'), lawyer: it.lawyer, posted: '-', messaged: '-', receivedAt: fmtKst(it.receivedAt), deadline: fmtKst(it.deadline, true), chatId: id, note: it.reason });
    return ['당번 직접 답변으로 기록했습니다. 아래 [답변 진행]에 답변 초안이 곧 나와요' + (it.aDraft ? ' (미리 만들어 둔 초안).' : ' (GPT 작성 1분쯤).')];
  }

  const lw = cfg.lawyers.find((l) => l.name === lawyer);
  if (!lw) throw new Error('배정 변호사를 선택해 주세요.');
  if (post) it.post = post;
  if (message) it.message = message;
  it.lawyer = lw.name;
  if (doMessage && !it.messaged && !it.message?.trim()) throw new Error('중간 안내 문구가 비어 있습니다. [문구 다시 쓰기]를 누르거나 직접 입력해 주세요.');

  if (doPost && !it.posted) {
    await gchat.postWithMention(lw.mention, it.post);
    it.posted = new Date().toISOString();
    // 순번대로 배정한 경우에만 다음 순번으로 (빠진 변호사님은 건너뛴 순번 기준)
    const order = rotationOrder(cfg, st);
    if (order.length && cfg.lawyers[order[0]].name === lw.name) {
      st.nextLawyerIndex = (order[0] + 1) % cfg.lawyers.length;
    }
    store.save(st);
    result.push(`스페이스에 ${lw.name} 변호사님 태그로 등록했습니다.`);
  }
  if (doMessage && !it.messaged) {
    await lawtalk.sendMessage(id, it.message);
    it.messaged = new Date().toISOString();
    store.save(st);
    result.push('로톡에 중간 안내 메시지를 보냈습니다.');
  }
  it.state = 'done';
  it.doneAt = new Date().toISOString();
  if (it.posted && !it.track) it.track = { stage: 'waitAnswer' };
  delete it.aDraft; // 변호사님께 전달했으면 미리 만든 직접 답변 초안은 필요 없음
  store.save(st);
  store.log({ at: fmtKst(it.doneAt), client: it.client, category: it.category, fields: (it.fields || []).join('/'), lawyer: lw.name, posted: it.posted ? 'O' : 'X', messaged: it.messaged ? 'O' : 'X', receivedAt: fmtKst(it.receivedAt), deadline: fmtKst(it.deadline, true), chatId: id, note: (it.dupNotes || []).join('; ') });
  return result.length ? result : ['게시·발송 없이 처리완료로 표시했습니다.'];
}

// 당번이 구글챗에 직접 올린 문의(자동 올리기 실패 등) → 처리완료로 바꾸고 변호사님 답변을 계속 따라감
// 건너뛴 문의도 다시 살릴 수 있음. 변호사님은 고른 값, 없으면 스페이스 글의 @태그에서 찾음
export function markManual(id, lawyer) {
  const cfg = loadConfig();
  const st = store.load();
  const it = st.items[id];
  if (!it) throw new Error('문의를 찾을 수 없습니다.');
  if (it.category === 'A' || it.weekend || it.filter) throw new Error('스페이스에 올리는 문의(B·C)만 할 수 있어요.');
  const now = new Date().toISOString();
  it.state = 'done';
  it.doneAt = now;
  it.posted ||= now; it.postedByHand = true;
  it.messaged ||= now;
  const lw = lawyer && cfg.lawyers.find((l) => l.name === lawyer);
  // 화면에서 고른 변호사님으로 두되, 스페이스 글의 @태그가 보이면 그걸로 바꿈 (직접 올릴 때 다른 분을 태그했을 수 있음)
  if (lw) it.lawyer = lw.name; else delete it.lawyer;
  it.lawyerFromThread = true;
  if (lw && !it.postFound) {
    const order = rotationOrder(cfg, st);
    if (order.length && cfg.lawyers[order[0]].name === lw.name) st.nextLawyerIndex = (order[0] + 1) % cfg.lawyers.length;
  }
  delete it.autoHeld; delete it.error;
  it.track = { ...(it.track || {}), stage: 'waitAnswer' };
  delete it.track.dismissed;
  store.save(st);
  logEvent(`${it.client}: 당번이 직접 올림으로 표시 → 변호사님 답변을 계속 따라가요`, 'info');
  store.log({ at: fmtKst(now), client: it.client, category: it.category, fields: (it.fields || []).join('/'), lawyer: it.lawyer || '-', posted: 'O', messaged: 'O', receivedAt: fmtKst(it.receivedAt), deadline: fmtKst(it.deadline, true), chatId: id, note: '당번이 직접 올림' });
  return [`처리완료로 바꿨어요. 스페이스의 "${it.client}" 글을 찾아 변호사님 답변을 따라갑니다 (아래 [답변 진행]).`];
}

export function skip(id) {
  const st = store.load();
  const it = st.items[id];
  if (!it) return;
  it.state = 'skipped';
  it.doneAt = new Date().toISOString();
  store.save(st);
  store.log({ at: fmtKst(it.doneAt), client: it.client, category: it.category, fields: (it.fields || []).join('/'), lawyer: '-', posted: 'X', messaged: 'X', receivedAt: fmtKst(it.receivedAt), deadline: fmtKst(it.deadline, true), chatId: id, note: '건너뜀' });
}

export function dismissFollowup(id) {
  const st = store.load();
  const it = st.items[id];
  if (it) { it.followupSeen = it.followup?.at || new Date().toISOString(); delete it.followup; }
  store.save(st);
}

export async function regenerate(id) {
  const st = store.load();
  const it = st.items[id];
  if (!it) throw new Error('문의를 찾을 수 없습니다.');
  try {
    if (it.state === 'error' || !it.category) {
      const cls = await gpt.classify(it.client, it.content);
      Object.assign(it, { category: cls.category, fields: cls.fields, reason: cls.reason, summary: cls.summary });
      it.post = gpt.buildSpacePost({ 시작: fmtKst(it.receivedAt), 마감: fmtKst(it.deadline, true), 의뢰인: it.client, 문의내용: it.content });
      if (!it.filterOverridden) markDup(it);
    }
    if (it.filter === '중복질문') it.message = '';
    else if (it.filter) it.message = await gpt.draftFilterMessage(it.client, it.content, it.category);
    else if (it.weekend) it.message = await gpt.draftWeekendMessage(it.client, it.content, it.offKind, it.category);
    else if (it.category !== 'A') it.message = await gpt.draftInterimMessage(it.client, it.content, it.later);
    it.state = 'ready';
    delete it.error;
  } catch (e) {
    it.state = 'error';
    it.error = e.message;
  }
  store.save(st);
}
