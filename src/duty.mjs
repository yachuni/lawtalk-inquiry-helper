// 3대 운영: 한 번에 한 PC(당번)만 일한다.
// - 회생팀 공유 드라이브(G:)의 법승도우미\로톡문의_공용 폴더를 함께 씀
//   · 당번확인\<이름>.json : PC마다 30초마다 "살아 있음" 신호 (각자 자기 파일만 씀 → 서로 덮어쓰지 않음)
//   · state.json·활동기록.txt : 처리 상태 (끝난 문의는 하루 뒤 내용 지움) (당번만 씀, 나머지는 읽기만)
// - 당번: 신호가 살아 있고 [부재]가 아닌 PC 중 [지금 내가 맡기]를 가장 최근에 누른 PC, 없으면 config.operators 순서
//   (이지선 대리 → 이승철 차장 → 성지현 팀장). 담당자를 아직 안 고른 PC는 맨 뒤.
// - 넘겨받을 PC는 앞 당번이 "일 안 함"을 알릴 때까지(또는 신호가 10분 끊길 때까지) 기다림 → 두 PC가 같이 일하지 않음
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, renameSync, copyFileSync, statSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { hostname } from 'node:os';
import { DATA_DIR, loadConfig } from './paths.mjs';

const OP_FILE = join(DATA_DIR, '담당자.json');
const DEAD_MS = 10 * 60000;       // 신호가 이만큼 끊기면 그 PC는 꺼진 것으로 봄 (구글 드라이브 동기화가 늦을 수 있어 넉넉히)
const TAKEOVER_MS = 12 * 3600000; // [지금 내가 맡기]는 12시간 유효
const START_GRACE_MS = process.env.DUTY_NO_GRACE ? 0 : 90000;     // 켜진 직후에는 다른 PC 신호를 먼저 읽고 판단
const startedAt = Date.now();

export const operators = () => loadConfig().operators || [];
function readOp() { try { return JSON.parse(readFileSync(OP_FILE, 'utf8')); } catch { return {}; } }
function writeOp(o) { writeFileSync(OP_FILE, JSON.stringify(o, null, 2), 'utf8'); }
export const myName = () => readOp().operator || null;
export const me = () => myName() || `미지정-${hostname()}`;
export function label(name) {
  const o = operators().find((x) => x.name === name);
  return o ? `${o.name} ${o.title}` : name?.startsWith('미지정') ? '담당자 미지정' : name || '';
}
export function setMyName(name) {
  if (!operators().some((o) => o.name === name)) throw new Error('담당자를 찾을 수 없습니다.');
  if (me() !== name) stop(); // 예전 이름의 신호는 "꺼짐"으로 (새 이름이 기다리지 않게)
  writeOp({ ...readOp(), operator: name });
}
export function setAway(on) { writeOp({ ...readOp(), away: !!on }); }
export function setTakeover(on) { writeOp({ ...readOp(), takeoverAt: on ? new Date().toISOString() : null }); }

// 공유 폴더: config.sharedDir 또는 G:\공유 드라이브\회생팀\법승도우미\로톡문의_공용 (없으면 만듦)
let shared = undefined, sharedCheckedAt = 0;
export function sharedDir() {
  if (shared !== undefined && Date.now() - sharedCheckedAt < 60000) return shared;
  sharedCheckedAt = Date.now();
  const cfg = loadConfig();
  if (cfg.sharedDir === false) return (shared = null);
  const cands = cfg.sharedDir ? [cfg.sharedDir] : ['G:\\공유 드라이브\\회생팀', 'G:\\Shared drives\\회생팀'].map((b) => join(b, '법승도우미', '로톡문의_공용'));
  for (const d of cands) {
    if (!existsSync(dirname(dirname(d)))) continue;
    try { mkdirSync(join(d, '당번확인'), { recursive: true }); return (shared = d); } catch {}
  }
  return (shared = null);
}
// 처리 상태를 두는 곳: 공유 폴더가 있으면 거기, 없으면 이 PC의 data
export const stateDir = () => sharedDir() || DATA_DIR;

function rank(name) {
  const i = operators().findIndex((o) => o.name === name);
  return i < 0 ? 99 : i;
}
export function peers() {
  const d = sharedDir();
  if (!d) return [];
  const out = [];
  for (const f of readdirSync(join(d, '당번확인'))) {
    if (!f.endsWith('.json')) continue;
    try {
      const p = JSON.parse(readFileSync(join(d, '당번확인', f), 'utf8'));
      p.alive = !p.stopped && Date.now() - new Date(p.at).getTime() < DEAD_MS
        && !(p.restartUntil && Date.now() > new Date(p.restartUntil).getTime()); // 다시 켜진다던 시간이 지나도 안 오면 꺼진 것
      p.label = label(p.name);
      out.push(p);
    } catch {}
  }
  return out.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

let last = { active: false, reason: 'starting' };
// 지금 이 PC가 당번인지 판단 (myRev: 이 PC에서 보이는 공유 state.json 의 저장 번호)
let syncWaitSince = 0;
export function decide(myRev = 0) {
  const d = sharedDir();
  if (!d) {
    // 공유 드라이브가 없으면: 담당자를 고른 PC는 쉼(여러 대가 같이 돌 수 있어서), 안 고른 PC는 예전처럼 혼자 일함
    return (last = myName() ? { active: false, reason: 'nodrive' } : { active: true, reason: 'legacy' });
  }
  if (Date.now() - startedAt < START_GRACE_MS) return (last = { active: false, reason: 'starting' });
  const op = readOp();
  const mine = { name: me(), away: !!op.away, takeoverAt: op.takeoverAt || null, alive: true };
  const list = peers().filter((p) => p.alive && p.name !== mine.name).concat(mine);
  const cands = list.filter((p) => !p.away);
  const tk = (p) => (p.takeoverAt && Date.now() - new Date(p.takeoverAt).getTime() < TAKEOVER_MS ? new Date(p.takeoverAt).getTime() : 0);
  cands.sort((a, b) => tk(b) - tk(a) || rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  const top = cands[0];
  if (!top) return (last = { active: false, reason: 'away', duty: null });
  if (top.name !== mine.name) return (last = { active: false, reason: 'standby', duty: top.name });
  const other = list.find((p) => p.name !== mine.name && p.active);
  if (other) return (last = { active: false, reason: 'waiting', duty: other.name });
  // 앞 당번이 마지막으로 저장한 상태를 구글 드라이브가 아직 안 가져왔으면 기다림 (같은 문의를 두 번 처리하지 않게). 최대 10분
  if (!last.active) {
    const newest = peers().filter((p) => p.name !== mine.name).reduce((a, p) => Math.max(a, p.stateRev || 0), 0);
    if (newest > myRev) {
      if (!syncWaitSince) syncWaitSince = Date.now();
      if (Date.now() - syncWaitSince < DEAD_MS) return (last = { active: false, reason: 'sync', duty: null });
    }
  }
  syncWaitSince = 0;
  return (last = { active: true, reason: 'duty', duty: mine.name });
}
export const isActive = () => last.active;
export const lastDecision = () => last;

// 살아 있음 신호 (working: 지금 일하는 중이면 true → 다음 당번이 기다림)
export function beat(working, status = {}) {
  const d = sharedDir();
  if (!d) return;
  const op = readOp();
  const f = join(d, '당번확인', `${me()}.json`);
  const body = { name: me(), at: new Date().toISOString(), active: !!working, away: !!op.away, takeoverAt: op.takeoverAt || null, host: hostname(), ...status };
  try { writeFileSync(f + '.tmp', JSON.stringify(body, null, 2), 'utf8'); renameSync(f + '.tmp', f); } catch {}
}

// 대기 PC → 당번 PC 부탁 (공유 폴더 요청\). 당번이 30초 안에 처리하고 지움
export function request(body) {
  const d = sharedDir();
  if (!d) throw new Error('공유 드라이브를 찾지 못했어요.');
  mkdirSync(join(d, '요청'), { recursive: true });
  writeFileSync(join(d, '요청', `${me()}-${Date.now()}.json`), JSON.stringify({ ...body, by: me(), at: new Date().toISOString() }), 'utf8');
}
export function takeRequests() {
  const d = sharedDir();
  if (!d || !existsSync(join(d, '요청'))) return [];
  const out = [];
  for (const f of readdirSync(join(d, '요청'))) {
    const p = join(d, '요청', f);
    try { out.push(JSON.parse(readFileSync(p, 'utf8'))); } catch {}
    try { unlinkSync(p); } catch {}
  }
  return out;
}
// 공유 폴더를 쓰기 시작하면 이 PC에 남은 예전 처리 기록 사본은 필요 없음 (의뢰인 정보가 쌓이지 않게)
let cleaned = false;
export function cleanLocalCopies() {
  if (cleaned || !sharedDir() || !existsSync(join(sharedDir(), 'state.json'))) return;
  cleaned = true;
  for (const f of ['state.json', '처리기록.csv', '활동기록.txt']) try { unlinkSync(join(DATA_DIR, f)); } catch {}
  try { unlinkSync(join(sharedDir(), '처리기록.csv')); } catch {} // 처리기록.csv 는 더 쓰지 않음 (기록은 로톡에 남음)
}

// 프로그램을 끌 때: "꺼짐"을 알려 다음 PC가 10분 기다리지 않고 바로 이어받게
// restartMs: 업데이트로 곧 다시 켜질 때. 그동안 다른 PC는 이 PC를 살아 있는 것으로 보고 기다림
export function stop(restartMs = 0) {
  const d = sharedDir();
  if (!d) return;
  const f = join(d, '당번확인', `${me()}.json`);
  const now = Date.now();
  const extra = restartMs ? { stopped: false, restartUntil: new Date(now + restartMs).toISOString() } : { stopped: true };
  try { const p = JSON.parse(readFileSync(f, 'utf8')); writeFileSync(f, JSON.stringify({ ...p, active: false, ...extra, at: new Date(now).toISOString() }, null, 2), 'utf8'); } catch {}
}

// 처음 공유 폴더를 쓸 때: 이 PC에 최근(6시간 안) 처리 상태가 있으면 공유 폴더로 옮겨 이어서 씀
export function seedShared() {
  const d = sharedDir();
  if (!d || existsSync(join(d, 'state.json'))) return false;
  const local = join(DATA_DIR, 'state.json');
  if (!existsSync(local) || Date.now() - statSync(local).mtimeMs > 6 * 3600000) return false;
  copyFileSync(local, join(d, 'state.json'));
  for (const f of ['활동기록.txt']) if (existsSync(join(DATA_DIR, f)) && !existsSync(join(d, f))) copyFileSync(join(DATA_DIR, f), join(d, f));
  return true;
}

// 화면·법승도우미 카드용 요약
export function view() {
  const dec = last;
  const ps = peers();
  const op = readOp();
  const dutyPeer = ps.find((p) => p.name === dec.duty);
  return {
    shared: !!sharedDir(), me: me(), myName: myName(), meLabel: label(me()), active: dec.active, reason: dec.reason,
    dutyName: dec.duty || null, dutyLabel: dec.duty ? label(dec.duty) : '', dutyPeer: dutyPeer || null,
    away: !!op.away, takeover: !!(op.takeoverAt && Date.now() - new Date(op.takeoverAt).getTime() < TAKEOVER_MS),
    operators: operators().map((o) => ({ name: o.name, label: label(o.name) })),
    peers: ps.map((p) => ({ name: p.name, label: p.label, alive: p.alive, away: p.away, active: p.active, at: p.at, restartUntil: p.restartUntil || null })),
  };
}
