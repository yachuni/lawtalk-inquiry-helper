// 수집 → 중복확인 → 분류 → 초안 생성, 그리고 승인 시 게시/발송
import * as lawtalk from './lawtalk.mjs';
import * as gchat from './gchat.mjs';
import * as gpt from './gpt.mjs';
import * as store from './store.mjs';
import { loadConfig } from './paths.mjs';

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
export function deadlineIso(receivedIso) {
  const cfg = loadConfig();
  return new Date(new Date(receivedIso).getTime() + cfg.postWindowHours * 3600 * 1000).toISOString();
}

// ---------- 상태 ----------
let notifier = null; // 법승도우미 연동 모드에서 새 문의 알림 팝업
export function setNotifier(fn) { notifier = fn; }
export function notify(title, body) { if (notifier) try { notifier(title, body); } catch {} }

// 로그인 풀림·GPT 실패 같은 '사람이 손봐야 하는 문제'. 풀리면 자동으로 지워지고, 알림은 같은 문제당 1시간에 한 번
const problems = {}; // key -> { text, since }
const alerted = {};
export function setProblem(key, text) {
  if (!problems[key]) problems[key] = { text, since: new Date().toISOString() };
  else problems[key].text = text;
  if (notifier && (!alerted[key] || Date.now() - alerted[key] > 3600000)) {
    alerted[key] = Date.now();
    try { notifier('로톡 빠른문의: 확인이 필요해요', text); } catch {}
  }
}
export function clearProblem(key) { delete problems[key]; delete alerted[key]; }
export const listProblems = () => Object.values(problems).map((p) => p.text);
const isLogin = (msg) => /로그인/.test(msg || '');
function problemFrom(msg) {
  if (/구글/.test(msg) && isLogin(msg)) return ['google', '구글 로그인이 풀렸어요. 전용 크롬에서 구글챗에 다시 로그인해 주세요. 로그인하면 밀린 문의는 자동으로 이어서 처리돼요.'];
  if (/로톡/.test(msg) && isLogin(msg)) return ['lawtalk', '로톡 로그인이 풀렸어요. 전용 크롬에서 로톡 매니저에 다시 로그인해 주세요. 로그인하면 자동으로 이어서 처리돼요.'];
  if (/GPT|Codex/i.test(msg)) return ['gpt', 'GPT(ChatGPT) 호출이 안 돼요. 사용량 한도이거나 로그인이 풀렸을 수 있어요. 15분마다 다시 시도해요.'];
  return null;
}
export function noteFailure(msg) { const p = problemFrom(msg); if (p) setProblem(p[0], p[1]); return !!p; }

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
  for (const p of s.problems) badges.push({ text: p.split('.')[0], cls: 'warn' });
  if (s.lastError && !s.problems.length) badges.push({ text: '확인 중 오류가 있어요', cls: 'warn' });
  badges.push(newCount ? { text: `새 문의 처리 대기 ${newCount}건`, cls: 'warn' } : { text: '새 문의 처리 대기 없음', cls: 'ok' });
  if (s.lastScan) {
    const k = new Date(new Date(s.lastScan).getTime() + 9 * 3600 * 1000);
    badges.push({ text: `마지막 확인 ${String(k.getUTCHours()).padStart(2, '0')}:${String(k.getUTCMinutes()).padStart(2, '0')}` });
  }
  badges.push({ text: `다음 순번 ${s.nextLawyer}` });
  return { version, idle: !isBusy() && !extra.busy, pending, badges };
}

let scanning = false;
let lastScan = null;
let lastError = null;
const progress = [];
function note(msg) {
  progress.push(`${new Date().toLocaleTimeString('ko-KR')} ${msg}`);
  if (progress.length > 30) progress.shift();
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
    scanning, lastScan, lastError, progress: progress.slice(-8),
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
      if (it && it.state === 'done' && c.lastMessage?.senderType === 'user' && it.doneAt && c.lastMessage.createdAt > it.doneAt) {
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
      if (same.length) dupNotes.push(`로톡에 같은 이름의 다른 상담 ${same.length}건 있음`);
      if (Object.values(st.items).some((i) => i.client === name && i.id !== c.id && i.state === 'done')) dupNotes.push('이 프로그램에서 같은 이름을 처리한 기록 있음');
      let spaceCheckPending = false;
      try {
        if (!spaceNames) { note('스페이스 기존 글 확인 중'); spaceNames = await gchat.recentClientNames(); clearProblem('google'); }
        if (spaceNames.includes(name)) dupNotes.push('스페이스에 같은 이름의 글이 이미 있음');
      } catch (e) {
        // 로그인 풀림이면 '나중에 다시 확인'으로 두고, 로그인되면 자동 진행 때 다시 확인
        if (noteFailure(e.message) && isLogin(e.message)) spaceCheckPending = true;
        else dupNotes.push(`스페이스 확인 실패: ${e.message}`);
      }

      const item = {
        id: c.id, client: name, content, receivedAt: c.createdAt, deadline: deadlineIso(c.createdAt),
        state: 'new', dupNotes, posted: false, messaged: false, weekend: isWeekendWindow(c.createdAt), offKind: offKind(c.createdAt), later: answerLater(c.createdAt), autoEligible: true, spaceCheckPending,
      };
      st.items[c.id] = item;
      store.save(st);

      try {
        note(`${name} 분류 중 (GPT)`);
        const cls = await gpt.classify(name, content);
        Object.assign(item, { category: cls.category, fields: cls.fields, reason: cls.reason, summary: cls.summary });
        item.post = gpt.buildSpacePost({ 시작: fmtKst(item.receivedAt), 마감: fmtKst(item.deadline, true), 의뢰인: name, 문의내용: content });
        if (item.weekend) {
          note(`${name} ${item.offKind} 접수 → ${item.offKind} 안내 문구 작성 중 (GPT)`);
          item.message = await gpt.draftWeekendMessage(name, content, item.offKind);
        } else if (cls.category !== 'A') {
          note(`${name} 중간 안내 문구 작성 중 (GPT)`);
          item.message = await gpt.draftInterimMessage(name, content, item.later);
        }
        item.state = 'ready';
        clearProblem('gpt');
      } catch (e) {
        item.state = 'error';
        item.error = e.message;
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
    // 오래된 기록 정리(30일): 상태 파일이 커져 느려지지 않게. 처리기록.csv는 그대로 보존.
    const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
    for (const [k, v] of Object.entries(st.items)) {
      if (['existing', 'done', 'skipped'].includes(v.state) && (v.doneAt || v.receivedAt) < cutoff) delete st.items[k];
    }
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
  if ((it.dupNotes || []).length) return `중복 의심 (${it.dupNotes.join(' / ')})`;
  if (!it.category) return '분류 안 됨';
  const minLeft = cfg.autoMinHoursLeft ?? 12;
  if (!it.weekend && it.category !== 'A' && it.deadline && new Date(it.deadline).getTime() - Date.now() < minLeft * 3600000) return `게재 마감까지 ${minLeft}시간도 안 남음 (배정할지 직접 판단해 주세요)`;
  if (it.weekend || it.category !== 'A') {
    if (!it.message?.trim()) return '안내 문구 없음';
    if (!it.weekend && !it.post?.trim()) return '스페이스 글 없음';
  }
  return null;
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
      if (spaceNames.includes(cur.client)) cur.dupNotes = [...(cur.dupNotes || []), '스페이스에 같은 이름의 글이 이미 있음'];
      delete cur.spaceCheckPending;
      store.save(st);
      Object.assign(it, cur);
    }
    const why = autoBlock(it, cfg);
    if (why) { it.autoTried = new Date().toISOString(); it.autoHeld = why; store.save(st); res.held.push(`${it.client} - ${why}`); note(`${it.client}: 자동 진행 안 함 (${why})`); continue; }
    const order = rotationOrder(cfg, st);
    if (!order.length && !it.weekend && it.category !== 'A') { it.autoTried = new Date().toISOString(); it.autoHeld = '배정할 수 있는 변호사님이 없음 (모두 빠짐)'; store.save(st); res.held.push(`${it.client} - ${it.autoHeld}`); continue; }
    it.autoTried = new Date().toISOString();
    store.save(st);
    const lawyer = order.length ? cfg.lawyers[order[0]].name : '';
    try {
      note(`${it.client} 자동 진행 중`);
      await approve(id, { category: it.category, lawyer, doPost: true, doMessage: true });
      st = store.load();
      st.items[id].auto = true;
      store.save(st);
      res.done.push(it.weekend ? `${it.client}: ${it.offKind || '주말'} 안내 발송` : it.category === 'A' ? `${it.client}: A유형 (팀장님 직접 답변)` : `${it.client} → ${lawyer} 변호사 배정·안내 완료`);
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
        } else {
          cur.autoHeld = `자동 진행 3번 실패: ${e.message}`;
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
    it.lawyer = '성지현 팀장(직접 답변)';
    it.track = { stage: 'drafting' }; // 답변 초안은 진행 확인 때 GPT가 만듦
    store.save(st);
    store.log({ at: fmtKst(it.doneAt), client: it.client, category: 'A', fields: (it.fields || []).join('/'), lawyer: it.lawyer, posted: '-', messaged: '-', receivedAt: fmtKst(it.receivedAt), deadline: fmtKst(it.deadline, true), chatId: id, note: it.reason });
    return ['A유형: 팀장님 직접 답변 대상으로 기록했습니다. 잠시 뒤 아래 [답변 진행]에 답변 초안이 준비됩니다.'];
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
  store.save(st);
  store.log({ at: fmtKst(it.doneAt), client: it.client, category: it.category, fields: (it.fields || []).join('/'), lawyer: lw.name, posted: it.posted ? 'O' : 'X', messaged: it.messaged ? 'O' : 'X', receivedAt: fmtKst(it.receivedAt), deadline: fmtKst(it.deadline, true), chatId: id, note: (it.dupNotes || []).join('; ') });
  return result.length ? result : ['게시·발송 없이 처리완료로 표시했습니다.'];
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
  if (st.items[id]) delete st.items[id].followup;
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
    }
    if (it.weekend) it.message = await gpt.draftWeekendMessage(it.client, it.content, it.offKind);
    else if (it.category !== 'A') it.message = await gpt.draftInterimMessage(it.client, it.content, it.later);
    it.state = 'ready';
    delete it.error;
  } catch (e) {
    it.state = 'error';
    it.error = e.message;
  }
  store.save(st);
}
