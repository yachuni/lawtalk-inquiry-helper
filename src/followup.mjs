// 4·5단계 도우미: 스페이스 스레드를 읽어 답변 진행 상황을 보여주고,
// 승인하면 (대표님 검토 요청 · 마감 리마인드 · 로톡 답변 게재 · 마무리 메시지 · 감사 답장 · 완료 스티커)를 대신 한다.
// 밖으로 나가는 일은 모두 팀장님이 화면에서 승인한 뒤에만 한다. 스레드 읽기는 읽기만 한다.
import * as lawtalk from './lawtalk.mjs';
import * as gchat from './gchat.mjs';
import * as gpt from './gpt.mjs';
import * as store from './store.mjs';
import { loadConfig } from './paths.mjs';
import { fmtKst, noteFailure, clearProblem, notify, logEvent, setDoing } from './core.mjs';

const MAX_PART = 1900; // 로톡 입력칸 2000자 제한보다 조금 작게
export const PART_SEP = '======== (여기서 나눠 보냄) ========';

let tracking = false;
let acting = 0;
let lastTrack = null;
export const isBusy = () => tracking || acting > 0;
export const lastTrackAt = () => lastTrack;

// 단계 이름 (화면 표시용)
export const STAGE_TEXT = {
  waitAnswer: '변호사님 답변 기다리는 중',
  answered: '답변 도착 · 대표님 검토 요청 전',
  reviewing: '대표님 검토 중',
  drafting: '게재 문구 준비 중',
  approved: '게재 승인됨 · 로톡 게재 대기',
  posted: '로톡 게재 완료',
  finished: '마무리 완료',
};

// 진행 확인 대상: 프로그램이 처리한 B/C(스페이스 등록) 또는 A유형, 최근 trackDays 일 이내, 마무리 전
function trackable(it, cfg) {
  if (it.state !== 'done' || !it.doneAt) return false;
  if (it.track?.stage === 'finished' || it.track?.dismissed) return false;
  if (Date.now() - new Date(it.doneAt).getTime() > (cfg.trackDays || 7) * 86400000) return false;
  return it.category === 'A' || !!it.posted;
}

// 변호사 답변을 로톡에 보낼 덩어리로: "5. 답변" 앞뒤로 나누고, 2000자 넘으면 문단 단위로 더 나눔
export function splitAnswer(text) {
  let t = (text || '').replace(/\r\n/g, '\n').replace(/답변\s*초안/g, '답변').trim();
  // 구글챗이 "1. 질문" 을 목록으로 바꾸며 번호를 지움 → "2." 가 있으면 "1." 을 되살림
  t = t.replace(/^(\[[^\]\n]*\]\s*\n+)?(질문(?: 정리)?)[ \t]*$/m, (all, pre, h) => (/^\s*2\.\s/m.test(t) ? `${pre || ''}1. ${h}` : all));
  // 직원에게 하는 머리말("@성지현 팀장 @정보현 대리 답변 드립니다" 등)은 의뢰인에게 보내지 않음
  const first = t.match(/^\s*1[.)]\s*\S/m);
  if (first && first.index > 0 && first.index < 300) t = t.slice(first.index).trim();
  else while (/^[^\n]*@[^\n]*(\n|$)/.test(t) && t.split('\n')[0].length < 120) t = t.replace(/^[^\n]*(\n|$)/, '').trim();
  const m = t.match(/^\s*5\.\s*답변/m);
  let parts = m && m.index > 0 ? [t.slice(0, m.index), t.slice(m.index)] : [t];
  const out = [];
  for (let p of parts.map((x) => x.trim()).filter(Boolean)) {
    while (p.length > MAX_PART) {
      let cut = p.lastIndexOf('\n', MAX_PART);
      if (cut < MAX_PART / 2) cut = p.lastIndexOf(' ', MAX_PART);
      if (cut < MAX_PART / 2) cut = MAX_PART;
      out.push(p.slice(0, cut).trim());
      p = p.slice(cut).trim();
    }
    if (p) out.push(p);
  }
  return out;
}
export const joinParts = (parts) => parts.join(`\n\n${PART_SEP}\n\n`);
export const parseParts = (text) => text.split(PART_SEP).map((x) => x.trim()).filter(Boolean);

// 스레드 내용으로 단계 판단
function judge(thread, cfg) {
  const msgs = thread.messages;
  if (!msgs.length) return { stage: 'waitAnswer' };
  const teamUid = msgs[0].uid;
  const rv = cfg.reviewer.name;
  let ai = -1;
  // 우리 팀 직원(당번) 글은 길어도 답변이 아님 (예: 팀장님이 대표님께 묻는 긴 글)
  const staff = (cfg.operators || []).map((o) => o.name).filter(Boolean);
  const isStaff = (m) => !cfg.testSingleAccount && staff.some((n) => (m.name || '').includes(n));
  msgs.forEach((m, i) => { if (i > 0 && (m.uid !== teamUid || cfg.testSingleAccount) && !isStaff(m) && m.text.length >= 150) ai = i; });
  if (ai < 0) return { stage: 'waitAnswer' };
  const after = msgs.slice(ai + 1);
  // 띄어쓰기·대소문자는 무시하고 비교 ("게 시 바랍니다", "Ok" 도 인정)
  const squash = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
  const words = (cfg.approvalWords || ['게재', '게시']).map(squash).filter(Boolean);
  const notOk = /수정|보완|고쳐|고치|다시|변경|빼고|빼주|추가해|확인해|보류|말고|않|안 ?되|지 ?마|말아/;
  const isApproval = (t) => t.length < 150 && words.some((w) => squash(t).includes(w)) && !notOk.test(t);
  const approved = after.some((m) => m.name.includes(rv) && isApproval(m.text));
  const reviewReq = after.some((m) => (m.uid === teamUid && (m.mentions.some((x) => x.includes(rv)) || /검토/.test(m.text))) || m.name.includes(rv));
  const thanked = approved && after.some((m, k) => m.uid === teamUid && k > after.findIndex((x) => x.name.includes(rv)));
  return { stage: approved ? 'approved' : reviewReq ? 'reviewing' : 'answered', answer: msgs[ai].text, answerBy: msgs[ai].name, answerIds: msgs[ai].ids, thanked };
}

// 주기적으로: 진행 중인 문의의 스레드를 차례로 읽어 단계 갱신
export const isTracking = () => tracking;
let firstTrack = true;
export async function trackAll() {
  if (tracking) return;
  tracking = true;
  try {
    const cfg = loadConfig();
    if (firstTrack) {
      // 켜질 때 한 번: 예전에 실패해서 멈춘 자동 검토 요청을 다시 시도할 수 있게
      firstTrack = false;
      const st = store.load();
      for (const it of Object.values(st.items)) if (it.track && !it.track.reviewRequested) delete it.track.autoReviewFails;
      store.save(st);
    }
    expireOverdue(cfg);
    const items = Object.values(store.load().items).filter((it) => trackable(it, cfg));
    const ids = items.map((it) => it.id);
    // 먼저 스페이스 목록을 한 번 훑어 글마다 답글 수를 봄 → 바뀐 글만 스레드를 엶 (실패하면 전부 예전처럼 읽음)
    let sums = null;
    const topicIds = items.filter((it) => it.category !== 'A' && it.track?.topicId).map((it) => it.track.topicId);
    if (topicIds.length) {
      setDoing('답변 진행 확인 중: 스페이스 글 목록 훑는 중');
      try { sums = await gchat.topicSummaries(topicIds, cfg.doneEmoji); } catch (e) {
        if (noteFailure(e.message) && /로그인/.test(e.message)) return;
      }
    }
    for (const id of ids) {
      setDoing(`답변 진행 확인 중: ${store.load().items[id]?.client} 스레드 확인 중`);
      try { await trackOne(id, sums?.[store.load().items[id]?.track?.topicId]); } catch (e) {
        const login = noteFailure(e.message) && /로그인/.test(e.message);
        const st = store.load();
        if (st.items[id]) {
          const t0 = st.items[id].track || {};
          st.items[id].track = { stage: st.items[id].category === 'A' ? 'drafting' : 'waitAnswer', ...t0, error: `진행 확인 실패: ${e.message}${/찾지 못했/.test(e.message) ? ' (글이 지워졌다면 [목록에서 빼기]를 눌러 주세요)' : ''}` };
          store.save(st);
        }
        if (login) break; // 로그인 풀림: 나머지도 다 실패하니 이번 차례는 그만 (로그인하면 다음 확인 때 이어서)
      }
    }
    lastTrack = new Date().toISOString();
  } finally {
    tracking = false;
    setDoing('');
  }
}

// 게재 마감이 지났는데 로톡에 답변을 아직 못 올린 문의: 로톡에서 더는 답변을 달 수 없으니 마감 처리로 끝냄
// (스레드·로톡에는 아무것도 안 남김, 활동 기록과 처리 기록에만). 게재를 이미 시작한 것(일부 보냄)은 건드리지 않음
function expireOverdue(cfg) {
  if (acting > 0) return; // [승인 후 진행] 등 게재 중이면 다음 확인 때
  const st = store.load();
  const now = Date.now();
  const done = [];
  for (const [id, it] of Object.entries(st.items)) {
    const t = it.track;
    if (!trackable(it, cfg) || !t || t.answerPosted || t.partsSent) continue;
    if (!it.deadline || new Date(it.deadline).getTime() > now) continue;
    t.prevStage = t.stage; t.stage = 'finished'; t.expired = true; t.finishedAt = new Date(now).toISOString();
    delete t.error; delete t.autoPublishHeld;
    done.push(it);
    store.log({ at: fmtKst(t.finishedAt), client: it.client, category: it.category, fields: (it.fields || []).join('/'), lawyer: it.lawyer || '-', posted: it.posted ? 'O' : '-', messaged: it.messaged ? 'O' : '-', receivedAt: fmtKst(it.receivedAt), deadline: fmtKst(it.deadline, true), chatId: id, note: `게재 마감 지남 (로톡 미게재, ${STAGE_TEXT[t.prevStage] || ''})` });
  }
  if (!done.length) return;
  store.save(st);
  for (const it of done) logEvent(`${it.client}: 게재 마감(${fmtKst(it.deadline, true)})이 지나 로톡에 답변을 달 수 없어 마감 처리했어요`, 'warn');
}

// 같은 문의를 동시에 두 번 확인하지 않게 (자동 확인과 [다시 확인]이 겹칠 때)
const inflight = new Map();
// sum: 스페이스 목록에서 본 이 글의 {replyCount, reacted} (없으면 스레드를 다 읽음)
export function trackOne(id, sum) {
  if (!inflight.has(id)) inflight.set(id, trackOneInner(id, sum).finally(() => inflight.delete(id)));
  return inflight.get(id);
}
const FULL_CHECK_MS = 10 * 60000; // 답글 수가 그대로여도 10분에 한 번은 스레드를 다 읽음 (고쳐 쓴 답변·승인 확인)
async function trackOneInner(id, sum) {
  const cfg = loadConfig();
  let st = store.load();
  let it = st.items[id];
  if (!it) return;
  const tr = (it.track ||= { stage: it.category === 'A' ? 'drafting' : 'waitAnswer' });
  const prevStage = tr.stage;
  delete tr.error;

  if (it.category === 'A') {
    // A: 답변 초안을 GPT로 한 번 만들어 둠 (팀장님이 고쳐서 게재)
    if (!tr.parts) {
      tr.stage = 'drafting'; store.save(st);
      // B로 들어와 미리 만들어 둔 초안이 있으면 그대로 (기다리지 않음)
      const draft = it.aDraft || await gpt.draftAnswerA(it.client, it.content);
      st = store.load(); it = st.items[id]; delete it.aDraft; it.track.parts = splitAnswer(draft); it.track.answerBy = 'GPT 초안 (팀장님 확인)';
      it.track.stage = it.track.answerPosted ? 'posted' : 'approved';
      store.save(st);
    }
    await prepareClosing(id);
    return;
  }

  // B/C: 기다리는 단계인데 목록에서 본 답글 수·스티커가 그대로면 스레드를 열지 않음
  const quiet = sum && ['waitAnswer', 'reviewing'].includes(tr.stage) && tr.replyCount === sum.replyCount
    && !(sum.reacted && !tr.reacted) && tr.fullCheckAt && Date.now() - new Date(tr.fullCheckAt).getTime() < FULL_CHECK_MS;
  if (quiet) {
    tr.lastCheck = new Date().toISOString();
    store.save(st);
    clearProblem('google');
    preClosing(id, tr);
    return;
  }

  // B/C: 스레드 읽기
  const thread = await gchat.readThread({ topicId: tr.topicId, client: it.client }, cfg.doneEmoji);
  clearProblem('google');
  st = store.load(); it = st.items[id]; const t = it.track;
  delete t.error;
  t.topicId = thread.topicId;
  t.lastCheck = new Date().toISOString();
  t.fullCheckAt = t.lastCheck;
  t.replyCount = thread.replyCount;
  if (thread.reacted) t.reacted ||= t.lastCheck;
  // 당번이 직접 올린 글: 담당 변호사님을 글의 @태그에서
  if (it.lawyerFromThread && thread.messages[0]) {
    const lw = cfg.lawyers.find((l) => thread.messages[0].mentions.some((x) => x.includes(l.name)));
    if (lw) { it.lawyer = lw.name; delete it.lawyerFromThread; }
  }
  const j = judge(thread, cfg);
  // 완료 스티커는 변호사님 답변 글에 (원글에 달린 예전 스티커도 인정)
  if ((j.answerIds || t.answerIds || []).some((x) => (thread.reactedIds || []).includes(x))) t.reacted ||= t.lastCheck;
  if (j.answer && !t.answerPosted) {
    // 답변이 바뀌었으면(수정본) 게재 문구도 새로
    if (t.answer !== j.answer) {
      t.answer = j.answer; t.parts = splitAnswer(j.answer); delete t.partsEdited; t.answerSeenAt = t.lastCheck;
      if (!t.closingSent) delete t.closing; // 미리 만든 마무리 문구는 바뀐 답변으로 다시
    }
    t.answerBy = j.answerBy;
    if (j.answerIds?.length) t.answerIds = j.answerIds;
  }
  if (j.thanked) t.thanked ||= t.lastCheck;
  if (t.answerPosted) t.stage = t.reacted && (t.closingSent || t.skipClosing) ? 'finished' : 'posted';
  else t.stage = j.stage;
  if (t.stage === 'answered' && t.reviewRequested) t.stage = 'reviewing'; // 우리가 이미 검토 요청을 올림
  if (t.reacted && t.stage !== 'finished' && !t.answerPosted) t.stage = 'finished'; // 팀장님이 직접 다 끝낸 경우
  if (prevStage !== t.stage && STAGE_MSG[t.stage]) logEvent(`${it.client}: ${STAGE_MSG[t.stage](it)}`, t.stage === 'approved' ? 'ok' : 'info');
  store.save(st);
  preClosing(id, t);
  if (t.stage === 'approved') await prepareClosing(id);
  if (t.stage === 'answered') await autoReview(id, cfg);
  if (t.stage === 'approved' || (t.stage === 'posted' && t.autoPublishStarted)) await autoPublish(id, cfg);
}

const shortErr = (m) => String(m || '').replace(/\s+/g, ' ').slice(0, 120);

// 대표님 게재 승인 → 로톡에 답변 게재 + 마무리 메시지 + 스레드 감사 인사 + 완료 스티커 (config.autoPublish, 기본 켜짐)
// B/C만 (A는 GPT 초안이라 팀장님이 확인 후 직접). 실패하면 다음 확인 때 남은 단계부터 다시 (3번까지)
async function autoPublish(id, cfg) {
  if (cfg.autoPublish === false) return;
  let it = store.load().items[id];
  const t = it?.track;
  if (!t || it.category === 'A' || t.stage === 'finished' || (t.autoPublishFails || 0) >= 3) return;
  const hold = (why) => {
    const st = store.load(); const tt = st.items[id].track;
    if (tt.autoPublishHeld === why) return;
    tt.autoPublishHeld = why; store.save(st);
    logEvent(`${it.client}: 로톡 자동 게재 멈춤 — ${why} → [답변 진행] 카드에서 확인 후 [승인 후 진행]`, 'warn');
    notify('로톡 자동 게재를 멈췄어요', `${it.client}: ${why}`);
  };
  if (!t.answerPosted && it.deadline && new Date(it.deadline).getTime() < Date.now()) return hold('게재 마감 시간이 지났어요');
  if (!t.parts?.length && !t.answerPosted) return hold('게재할 답변을 읽지 못했어요');
  if (!t.closing?.trim() && !t.skipClosing) return; // 마무리 문구(GPT) 준비 중 → 다음 확인 때
  if (!t.autoPublishStarted && !t.answerPosted && !t.partsSent) {
    // 팀장님이 로톡에서 직접 답변을 이미 올렸으면 두 번 올리지 않게: 중간 안내 뒤에 우리 쪽 메시지가 더 있으면 멈춤
    const msgs = await lawtalk.getMessages(id);
    const ours = msgs.filter((m) => m.senderType === 'lawyer' && m.content?.trim());
    const interim = (it.message || '').trim().slice(0, 20);
    const extra = ours.filter((m) => !(interim && m.content.trim().startsWith(interim)));
    if (extra.length) {
      // 당번이 로톡에 답변을 직접 올린 경우: 답변만큼 길고 3분 동안 더 안 올라오면 → 감사 인사·완료 스티커만 (로톡에는 더 안 보냄)
      const len = extra.reduce((n, m) => n + m.content.trim().length, 0);
      const last = Math.max(...extra.map((m) => new Date(m.createdAt || 0).getTime()));
      const answerLen = (t.parts || []).join('').length;
      if (len >= Math.min(300, answerLen * 0.5) && last && Date.now() - last > 3 * 60000) {
        logEvent(`${it.client}: 로톡에 직접 올린 답변 확인 → 감사 인사·완료 스티커만 남겨요`, 'info');
        return manualDoneInner(id);
      }
      if (len >= Math.min(300, answerLen * 0.5)) return; // 아직 올리는 중일 수 있음 → 다음 확인 때
      return hold('로톡에 이미 다른 메시지가 있어요 (답변을 직접 올리셨다면 [직접 게재했어요])');
    }
  }
  if (!t.autoPublishStarted) {
    const st = store.load(); st.items[id].track.autoPublishStarted = new Date().toISOString(); store.save(st);
    logEvent(`${it.client}: 대표님 게재 승인 확인 → 로톡에 답변 게재 시작`, 'info');
  }
  try {
    await finish(id, { doAnswer: true, doClosing: true, doThanks: true, doReaction: true });
    it = store.load().items[id];
    notify('로톡에 답변을 게재했어요', `${it.client} (${it.lawyer} 변호사님 답변) · 마무리 메시지·완료 스티커까지`);
  } catch (e) {
    const st = store.load(); const tt = st.items[id].track;
    // 답변·마무리·감사 인사는 끝났고 완료 스티커만 안 될 때: 스티커는 표시일 뿐이라 2번 실패하면 그냥 끝냄 (팀장님께 요청 안 함)
    if (tt.answerPosted && (tt.closingSent || tt.skipClosing) && tt.thanked && !tt.reacted && (tt.autoPublishFails || 0) >= 1 && !/로그인/.test(e.message)) {
      tt.reactionSkipped = new Date().toISOString();
      tt.stage = 'finished'; tt.finishedAt = tt.reactionSkipped;
      delete tt.error;
      store.save(st);
      logEvent(`${it.client}: 로톡 답변 게재·마무리 완료 (완료 스티커는 달지 못했어요 — ${shortErr(e.message)}${gchat.lastFailShot() ? ` · 화면 사진: data\\${gchat.lastFailShot()}` : ''})`, 'ok');
      store.log({ at: fmtKst(tt.finishedAt), client: it.client, category: it.category, fields: (it.fields || []).join('/'), lawyer: it.lawyer, posted: it.posted ? 'O' : '-', messaged: 'O', receivedAt: fmtKst(it.receivedAt), deadline: fmtKst(it.deadline, true), chatId: id, note: `답변 게재 완료 (${tt.answerBy || ''}, 스티커 생략)` });
      return;
    }
    if (/로그인/.test(e.message)) { store.save(st); noteFailure(e.message); return; } // 로그인 풀림은 횟수에 안 셈 (로그인하면 이어서)
    tt.autoPublishFails = (tt.autoPublishFails || 0) + 1;
    tt.error = `로톡 자동 게재 실패 (${tt.autoPublishFails}/3): ${e.message}`;
    store.save(st);
    if (!noteFailure(e.message)) logEvent(`${it.client}: 로톡 자동 게재 실패 (${tt.autoPublishFails}/3: ${shortErr(e.message)}) — ${tt.autoPublishFails < 3 ? '다음 확인 때 남은 단계부터 다시' : '[답변 진행] 카드에서 확인 후 [승인 후 진행]'}`, 'warn');
  }
}

// 변호사님 답변이 올라오면 대표님께 검토 요청을 자동으로 (config.autoReview, 기본 켜짐)
// 답변을 여러 번 나눠 올리실 수 있어, 답변이 1분(reviewWaitMinutes) 동안 그대로일 때 요청. 실패하면 다음 확인 때 다시 (3번까지)
const STAGE_MSG = {
  answered: (it) => `${it.lawyer} 변호사님 답변 도착 → 대표님께 검토 요청을 자동으로 올립니다`,
  reviewing: () => '대표님 검토 중 (대표님 답장을 기다립니다)',
  approved: (it) => it.category === 'A' ? '게재 준비됨 → [답변 진행] 카드에서 내용 확인 후 [승인 후 진행]을 눌러 주세요' : (loadConfig().autoPublish === false ? '대표님 게재 승인 → [답변 진행] 카드에서 내용 확인 후 [승인 후 진행]을 눌러 주세요' : '대표님 게재 승인 → 마무리 문구를 만든 뒤 로톡에 자동으로 게재합니다'),
  finished: () => '마무리 완료',
};
async function autoReview(id, cfg) {
  if (cfg.autoReview === false) return;
  const it = store.load().items[id];
  const t = it?.track;
  if (!t || t.reviewRequested || (t.autoReviewFails || 0) >= 3) return;
  if (t.answerSeenAt && Date.now() - new Date(t.answerSeenAt).getTime() < (cfg.reviewWaitMinutes ?? 0) * 60000) return;
  try {
    await requestReview(id, {});
    notify('대표님 검토 요청을 올렸어요', `${it.client} (${it.lawyer} 변호사님 답변)`);
    logEvent(`${it.client}: 구글챗 스레드에 @이승우 대표님 검토 요청 올림`, 'ok');
  } catch (e) {
    const st = store.load();
    const tt = st.items[id].track;
    if (/로그인/.test(e.message)) { noteFailure(e.message); return; }
    tt.autoReviewFails = (tt.autoReviewFails || 0) + 1;
    tt.error = `대표님 검토 요청 자동 진행 실패 (${tt.autoReviewFails}/3): ${e.message}`;
    store.save(st);
    noteFailure(e.message);
  }
}

// 게재 승인 뒤 마무리 메시지 초안 (한 번만)
const closingJobs = new Map();
function prepareClosing(id) {
  if (!closingJobs.has(id)) closingJobs.set(id, prepareClosingInner(id).finally(() => closingJobs.delete(id)));
  return closingJobs.get(id);
}
async function prepareClosingInner(id) {
  let st = store.load();
  let it = st.items[id];
  if (!it?.track || it.track.closing || it.track.closingSent) return;
  const answer = (it.track.parts || []).join('\n\n');
  const closing = await gpt.draftClosingMessage(it.client, it.content, answer, it.category);
  st = store.load(); it = st.items[id];
  // 만드는 동안 답변이 바뀌었으면 버림 (다음 확인 때 새 답변으로 다시)
  if (!it?.track || it.track.closing || (it.track.parts || []).join('\n\n') !== answer) return;
  it.track.closing = closing;
  store.save(st);
}

// 변호사님 답변이 오면 마무리 문구(GPT)를 미리 만들어 둠 → 대표님 승인 뒤 바로 게재 (기다리지 않고 뒤에서)
function preClosing(id, t) {
  if (!['answered', 'reviewing'].includes(t.stage) || !t.parts?.length || t.closing || t.closingSent || t.answerPosted) return;
  prepareClosing(id).catch((e) => console.error('마무리 문구 미리 만들기 실패:', e.message));
}

// 마감 임박(답변 대기) 여부
export function needsReminder(it, cfg = loadConfig()) {
  const t = it.track;
  if (!t || t.stage !== 'waitAnswer' || t.reminded || !it.deadline) return false;
  const left = new Date(it.deadline).getTime() - Date.now();
  return left > 0 && left < (cfg.remindHoursBeforeDeadline || 6) * 3600000;
}

// 팀장님이 눌러야 할 일이 있는지 (법승도우미 카드 '할 일' 수)
export function needsAction(it) {
  const t = it.track;
  if (!t || it.state !== 'done' || t.dismissed) return false;
  return t.stage === 'answered' || t.stage === 'approved' || (t.stage === 'posted' && !t.reacted && it.category !== 'A') || needsReminder(it);
}

// ---------- 승인 후 실행 ----------
async function withActing(id, fn) {
  acting++;
  try {
    const r = await fn();
    const st = store.load();
    if (st.items[id]?.track) { delete st.items[id].track.error; store.save(st); }
    return r;
  } catch (e) {
    const st = store.load();
    if (st.items[id]?.track) { st.items[id].track.error = `멈춤: ${e.message}`; store.save(st); }
    throw e;
  } finally {
    acting--;
  }
}

// 대표님께 검토 요청 (스레드 답장)
export function requestReview(id, { text }) {
  return withActing(id, async () => {
    const cfg = loadConfig();
    const it = store.load().items[id];
    await gchat.replyInThread({ topicId: it.track?.topicId, client: it.client }, { mention: cfg.reviewer.mention || null, text: text || cfg.reviewRequestText });
    const st = store.load();
    Object.assign(st.items[id].track, { reviewRequested: new Date().toISOString(), stage: 'reviewing' });
    store.save(st);
    return ['대표님께 검토 요청을 스레드에 올렸습니다.'];
  });
}

// 담당 변호사님께 마감 리마인드 (스레드 답장)
export function remind(id, { text }) {
  return withActing(id, async () => {
    const cfg = loadConfig();
    const it = store.load().items[id];
    const lw = cfg.lawyers.find((l) => l.name === it.lawyer);
    await gchat.replyInThread({ topicId: it.track?.topicId, client: it.client }, { mention: lw?.mention, text: text || reminderText(it) });
    const st = store.load();
    st.items[id].track.reminded = new Date().toISOString();
    store.save(st);
    return ['담당 변호사님께 마감 안내를 스레드에 올렸습니다.'];
  });
}
export const reminderText = (it) => `변호사님, 이 문의는 게재 마감이 ${fmtKst(it.deadline, true)}입니다. 시간 되실 때 답변 부탁드립니다.`;

// 로톡 게재 + 마무리 메시지 + 감사 답장 + 완료 스티커 (체크한 것만, 이미 끝난 단계는 건너뜀)
export function finish(id, { answerText, closing, doAnswer, doClosing, doThanks, doReaction }) {
  return withActing(id, async () => {
    const cfg = loadConfig();
    let st = store.load();
    let it = st.items[id];
    const t = it.track;
    const res = [];
    if (answerText != null) { t.parts = parseParts(answerText); t.partsEdited = true; }
    if (closing != null) t.closing = closing;
    store.save(st);

    if (doAnswer && !t.answerPosted) {
      if (!t.parts?.length) throw new Error('게재할 답변이 비어 있습니다.');
      const sent = t.partsSent || 0;
      for (let k = sent; k < t.parts.length; k++) {
        if (t.parts[k].length > 2000) throw new Error(`${k + 1}번째 덩어리가 2000자를 넘습니다. 구분선으로 나눠 주세요.`);
        await lawtalk.sendMessage(id, t.parts[k]);
        st = store.load(); st.items[id].track.partsSent = k + 1; store.save(st);
      }
      st = store.load(); it = st.items[id]; it.track.answerPosted = new Date().toISOString(); it.track.stage = 'posted'; store.save(st);
      res.push(`로톡에 답변을 올렸습니다 (${it.track.parts.length}개 메시지).`);
    }
    st = store.load(); it = st.items[id];
    if (doClosing && !it.track.closingSent && !it.track.skipClosing) {
      if (!it.track.answerPosted) throw new Error('답변 게재가 먼저 끝나야 마무리 메시지를 보냅니다.');
      if (!it.track.closing?.trim()) throw new Error('마무리 메시지가 비어 있습니다.');
      await lawtalk.sendMessage(id, it.track.closing);
      st = store.load(); st.items[id].track.closingSent = new Date().toISOString(); store.save(st);
      res.push('로톡에 마무리 메시지를 보냈습니다.');
    } else if (!doClosing) { st = store.load(); st.items[id].track.skipClosing = true; store.save(st); }
    st = store.load(); it = st.items[id];
    if (it.category !== 'A') {
      if (doThanks && !it.track.thanked) {
        await gchat.replyInThread({ topicId: it.track.topicId, client: it.client }, { text: cfg.thanksText });
        st = store.load(); st.items[id].track.thanked = new Date().toISOString(); store.save(st);
        res.push('스레드에 감사 인사를 남겼습니다.');
      }
      if (doReaction && !it.track.reacted) {
        await gchat.addReaction({ topicId: it.track.topicId, client: it.client }, cfg.doneEmoji, it.track.answerIds);
        st = store.load(); st.items[id].track.reacted = new Date().toISOString(); store.save(st);
        res.push('변호사님 답변 글에 완료 스티커를 달았습니다.');
      }
    }
    st = store.load(); it = st.items[id];
    const t2 = it.track;
    if (t2.answerPosted && (t2.closingSent || t2.skipClosing) && (it.category === 'A' || t2.reacted || !doReaction)) {
      t2.stage = 'finished'; t2.finishedAt = new Date().toISOString();
      logEvent(`${it.client}: 로톡에 답변 게재·마무리 완료`, 'ok');
      store.log({ at: fmtKst(t2.finishedAt), client: it.client, category: it.category, fields: (it.fields || []).join('/'), lawyer: it.lawyer, posted: it.posted ? 'O' : '-', messaged: 'O', receivedAt: fmtKst(it.receivedAt), deadline: fmtKst(it.deadline, true), chatId: id, note: `답변 게재 완료 (${t2.answerBy || ''})` });
    }
    store.save(st);
    return res.length ? res : ['바뀐 것이 없습니다.'];
  });
}

// 로톡 답변을 당번이 직접 올린 경우: 게재 완료로 표시 → 스레드 감사 인사 + 완료 스티커 (로톡에는 아무것도 안 보냄)
export function manualDone(id) { return manualDoneInner(id); }
async function manualDoneInner(id) {
  const st = store.load();
  const it = st.items[id];
  if (!it?.track) throw new Error('답변 진행 중인 문의가 아닙니다.');
  const t = it.track;
  if (!t.answerPosted) { t.answerPosted = new Date().toISOString(); t.answerByHand = true; t.answerBy ||= '당번 직접 게재'; }
  if (!t.closingSent) t.skipClosing = true;
  t.autoPublishStarted ||= new Date().toISOString(); // 스티커가 실패해도 다음 확인 때 이어서
  delete t.autoPublishHeld;
  store.save(st);
  if (it.category === 'A') return finish(id, { doClosing: false });
  return finish(id, { doClosing: false, doThanks: true, doReaction: true });
}

// 목록에서 빼기 (직접 처리한 경우)
export function dismiss(id) {
  const st = store.load();
  if (st.items[id]) { st.items[id].track = { ...(st.items[id].track || {}), dismissed: true }; store.save(st); }
}

// 마무리 메시지 / A 답변 초안 다시 쓰기
export async function regen(id, what) {
  const st = store.load();
  const it = st.items[id];
  if (!it?.track) return;
  if (what === 'answerA') { delete it.track.parts; store.save(st); await trackOne(id); }
  else { delete it.track.closing; store.save(st); await prepareClosing(id); }
}
