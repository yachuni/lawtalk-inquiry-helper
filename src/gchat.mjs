// 구글챗 로톡상담 스페이스: 기존 글 확인(중복 체크) + 새 글 게시(승인 후)
import { getPage } from './browser.mjs';
import { loadConfig, DATA_DIR } from './paths.mjs';
import { readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.mjs';

const THREAD_VIEW = '[data-topic-id][data-is-detailed-thread-view="true"][data-is-main-view]';
const TOPICS = '[data-topic-id][data-is-main-view="true"]:not([data-is-detailed-thread-view="true"])';

// 구글챗이 주소는 그대로 두고 '로그아웃되었습니다. 다시 로그인해 주세요.' 창을 띄우는 경우
const LOGOUT_TEXT = /로그아웃되었습니다|다시 로그인해 주세요|signed out|sign in again/i;
async function loggedOutDialog(page) {
  try {
    const d = page.locator('[data-dynamite-dialog-container], [role="dialog"], [role="alertdialog"]').filter({ hasText: LOGOUT_TEXT });
    return (await d.count()) > 0 && (await d.first().isVisible());
  } catch { return false; }
}
const LOGIN_ERROR = '구글 로그인이 필요합니다. 전용 크롬 창에서 구글 계정으로 다시 로그인해 주세요.';
// 오류 문구를 짧고 알아보기 쉽게 (긴 기술 로그 제거), 로그아웃 창이 원인이면 로그인 안내로
const shortMsg = (m) => String(m || '').replace(/\u001b\[[0-9;]*m/g, '').split(/Call log:|=+ logs =+/)[0].replace(/\s+/g, ' ').trim().slice(0, 160);
function gop(fn) {
  return withLock('gchat', async () => {
    try { return await fn(); } catch (e) {
      if (e.message === LOGIN_ERROR) throw e;
      let page = null;
      try { page = await getPage(loadConfig().chatSpaceUrl, { navigate: false }); } catch {}
      if (page && (page.url().includes('accounts.google.com') || await loggedOutDialog(page))) throw new Error(LOGIN_ERROR);
      const m = shortMsg(e.message);
      throw new Error(/Timeout|timeout/.test(m) ? `구글챗 화면이 제때 응답하지 않아 멈췄습니다. 다음 확인 때 다시 시도합니다. (${m.slice(0, 80)})` : m);
    }
  });
}

async function spacePage() {
  const cfg = loadConfig();
  const page = await getPage(cfg.chatSpaceUrl, { navigate: false });
  // 다른 화면이거나 스레드가 열려 있으면 스페이스 첫 화면으로 (입력칸을 헷갈리지 않게)
  const threadOpen = await page.locator(THREAD_VIEW).count().catch(() => 0);
  if (!page.url().includes(new URL(cfg.chatSpaceUrl).pathname) || threadOpen) {
    await page.goto(cfg.chatSpaceUrl, { waitUntil: 'domcontentloaded' });
  }
  // 구글이 가끔 '본인 확인(confirmidentifier, passive)' 화면을 잠깐 거쳐 저절로 돌아옴 → 최대 45초 기다린 뒤에도 그대로면 로그인 필요
  if (page.url().includes('accounts.google.com')) {
    await page.waitForURL((u) => !String(u).includes('accounts.google.com'), { timeout: 45000 }).catch(() => {});
    if (page.url().includes('accounts.google.com')) {
      throw new Error(LOGIN_ERROR);
    }
    await page.waitForTimeout(2000);
  }
  // 로그아웃 창이 떠 있으면 한 번 새로 불러 봄 (구글이 저절로 다시 로그인시키는 경우) → 그래도 있으면 로그인 필요
  if (await loggedOutDialog(page)) {
    await page.goto(cfg.chatSpaceUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForURL((u) => !String(u).includes('accounts.google.com'), { timeout: 45000 }).catch(() => {});
    await page.waitForTimeout(3000);
    if (page.url().includes('accounts.google.com') || await loggedOutDialog(page)) throw new Error(LOGIN_ERROR);
  }
  const box = page.locator('div[role="textbox"][contenteditable="true"]').last();
  await box.waitFor({ state: 'visible', timeout: 30000 });
  return { page, box };
}

async function clearBox(page, box) {
  await box.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await page.keyboard.press('Escape');
}

// 스페이스에 최근 올라온 글 중 "의뢰인 : 이름" 목록
export function recentClientNames() {
  return gop(async () => {
    const { page } = await spacePage();
    await page.waitForTimeout(1500);
    const text = await page.locator('main, [role="main"]').first().innerText().catch(() => page.locator('body').innerText());
    const names = new Set();
    for (const m of text.matchAll(/의뢰인\s*:\s*([^\n]+)/g)) names.add(m[1].trim());
    return [...names];
  });
}

// @멘션을 넣어 글 게시. body는 멘션 줄을 뺀 본문.
export function postWithMention(mentionQuery, body) {
  return gop(async () => {
    const { page, box } = await spacePage();
    const before = (await box.innerText()).trim();
    if (before) throw new Error('구글챗 입력칸에 이미 쓰던 글이 있어 멈췄습니다. 입력칸을 비운 뒤 다시 승인해 주세요.');
    await box.click();

    await typeMention(page, box, mentionQuery);
    await typeBodyAndSend(page, box, body, true);
    return true;
  });
}

// "@" 후 이름을 천천히 입력해야 자동완성 목록이 뜸 → "이름 변호사" 항목 선택
async function typeMention(page, box, mentionQuery) {
  // 자동완성이 늦게 뜰 때가 있어 한 번 더 시도
  for (let attempt = 1; ; attempt++) {
    try { return await typeMentionOnce(page, box, mentionQuery, attempt === 1 ? 10000 : 20000); }
    catch (e) {
      if (attempt >= 2 || /정확히/.test(e.message)) throw e;
      await page.waitForTimeout(3000);
      await box.click();
    }
  }
}
async function typeMentionOnce(page, box, mentionQuery, waitMs) {
  await page.keyboard.type('@', { delay: 100 });
  await page.waitForTimeout(800);
  for (const ch of mentionQuery) await page.keyboard.type(ch, { delay: 150 });
  const esc = mentionQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exact = new RegExp(`(^|[^가-힣])${esc}([^가-힣]|$)`);
  const anyOption = page.locator('li[role="option"]').filter({ hasText: mentionQuery }).first();
  const exactOpts = page.locator('li[role="option"]').filter({ hasText: exact });
  try {
    await anyOption.waitFor({ state: 'visible', timeout: waitMs });
    await page.waitForTimeout(700); // 목록이 다 뜰 때까지
  } catch {
    await clearBox(page, box);
    throw new Error(`구글챗 자동완성에서 "${mentionQuery}"님을 찾지 못해 멈췄습니다. (config.json의 mention 값 확인)`);
  }
  const n = await exactOpts.count();
  if (n === 0) {
    await clearBox(page, box);
    throw new Error(`구글챗 자동완성에 이름이 정확히 "${mentionQuery}"인 분이 없어 멈췄습니다. (비슷한 이름만 있음)`);
  }
  // 같은 이름이 여럿이면 직함(변호사 등)이 붙은 쪽
  const titled = exactOpts.filter({ hasText: /변호사|팀장|대리|과장|차장|실장|대표/ });
  await ((n > 1 && (await titled.count()) === 1) ? titled : exactOpts).first().click();
  await page.waitForTimeout(500);
  if ((await box.locator('[data-member-id^="user/"]').count()) === 0) {
    await clearBox(page, box);
    throw new Error('멘션 태그가 들어가지 않아 멈췄습니다.');
  }
}

// 본문 입력(줄바꿈은 Shift+Enter, Enter는 전송) 후 보내고 입력칸이 비었는지 확인
async function typeBodyAndSend(page, box, body, newlineFirst) {
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 || newlineFirst) await page.keyboard.press('Shift+Enter');
    if (lines[i]) await page.keyboard.insertText(lines[i]);
  }
  await page.waitForTimeout(400);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(2500);
  const left = (await box.innerText()).replace(/[​\s]/g, '');
  if (left.length > 0) throw new Error('구글챗 전송을 확인하지 못했습니다. 스페이스 화면을 확인해 주세요.');
}

// ---------- 스레드(답장) ----------
// 스페이스 글 찾기: 저장해 둔 topicId 우선, 없으면 "의뢰인 : 이름" 글 중 가장 최근 것. 안 보이면 위로 스크롤.
async function findTopic(page, { topicId, client }) {
  for (let i = 0; i < 15; i++) {
    const loc = topicId
      ? page.locator(`${TOPICS}[data-topic-id="${topicId}"]`)
      : page.locator(TOPICS).filter({ hasText: `의뢰인 : ${client}` });
    if (await loc.count()) return loc.last();
    const list = page.locator(TOPICS).first();
    if (await list.count()) await list.hover().catch(() => {});
    await page.mouse.wheel(0, -4000);
    await page.waitForTimeout(1200);
  }
  throw new Error(`스페이스에서 "${client}" 글을 찾지 못했습니다.`);
}

async function openThread(page, topic) {
  const n = await topic.getAttribute('data-reply-count-to-display');
  const btn = Number(n) > 0
    ? topic.getByRole('button', { name: /답장 \d+개/ }).first()
    : topic.getByRole('button', { name: /스레드에서 답장|대화목록에서 답장|^답장$/ }).first();
  // 마우스를 올려야 나타나는 버튼이라 위치가 흔들림 → 올린 뒤 버튼을 직접 누름
  await topic.locator('div[role="group"][data-id]').first().hover().catch(() => topic.hover());
  await btn.waitFor({ state: 'attached', timeout: 10000 });
  await btn.evaluate((b) => b.click());
  await page.locator(THREAD_VIEW).first().waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForTimeout(1500);
}

function readRows(page) {
  return page.evaluate((sel) => {
    const t = document.querySelector(sel);
    if (!t) return [];
    const names = {};
    for (const s of t.querySelectorAll('[data-member-id][data-name]')) names[s.getAttribute('data-member-id').split('/').pop()] = s.getAttribute('data-name');
    return [...t.querySelectorAll('div[role="group"][data-id]')].map((r) => {
      // 복사본을 화면 밖에 붙여 읽음: 줄바꿈 유지 + 인용·머리글 제거 + 구글챗이 지운 목록 번호(1. 2.) 되살림
      const c = r.cloneNode(true);
      c.querySelectorAll('[data-message-part="quoted-message"], [jsname="A9KrYd"]').forEach((e) => e.remove());
      c.querySelectorAll('ol').forEach((ol) => {
        let n = Number(ol.getAttribute('start')) || 1;
        for (const li of ol.children) if (li.tagName === 'LI') li.insertBefore(document.createTextNode(`${n++}. `), li.firstChild);
      });
      c.querySelectorAll('ul > li').forEach((li) => li.insertBefore(document.createTextNode('- '), li.firstChild));
      const box = document.createElement('div');
      box.style.cssText = 'position:fixed;left:-100000px;top:0;width:900px;';
      box.appendChild(c);
      document.body.appendChild(box);
      const raw = c.innerText;
      box.remove();
      const nm = (r.querySelector('[data-name]') || {}).getAttribute?.('data-name') || '';
      const text = raw.split('\n').map((l) => l.trimEnd())
        .filter((l) => !/^\s*,\s*$|^\s*(오전|오후)\s?\d{1,2}:\d{2}\s*$|^\d+(분|시간)( 전)?$|^방금( 전)?$|^나$|^인용됨$|^발신자$|^인용 종료|^인용된 원본|^수정함$|^반응 추가$|^\d+$/.test(l.trim()) && (!nm || l.trim() !== nm))
        .join('\n').replace(/\n{3,}/g, '\n\n').trim();
      const quoted = !!r.querySelector('[data-message-part="quoted-message"]');
      const mentions = [...r.querySelectorAll('[data-member-id^="user/"]')].filter((m) => !m.closest('[jsname="A9KrYd"]') && !m.closest('[data-message-part="quoted-message"]')).map((m) => m.innerText.replace('@', '').trim()).filter(Boolean);
      const uid = r.getAttribute('data-user-id');
      const hasHeader = !!r.querySelector('[data-name]');
      return { id: r.getAttribute('data-id'), uid, name: names[uid] || '', text, quoted, mentions, hasHeader };
    });
  }, THREAD_VIEW);
}

// 연속된 같은 사람의 줄을 하나로 합침 (이름 없는 줄 = 앞 사람의 이어진 메시지)
function mergeRows(rows) {
  const out = [];
  for (const r of rows) {
    const prev = out[out.length - 1];
    if (prev && prev.uid === r.uid && !r.hasHeader) { prev.text = `${prev.text}\n${r.text}`.trim(); prev.ids.push(r.id); prev.quoted ||= r.quoted; prev.mentions.push(...r.mentions); }
    else out.push({ ...r, ids: [r.id], mentions: [...r.mentions] });
  }
  for (const m of out) if (!m.name) m.name = out.find((x) => x.uid === m.uid && x.name)?.name || '';
  return out;
}

// 진행 확인용: 스페이스 글 목록을 한 번 훑어 글마다 답글 수·완료 스티커 여부 (스레드는 열지 않음, 읽기만 함)
// topicIds 가 다 보일 때까지 위로 스크롤 (최대 15번). 스크롤했으면 맨 아래로 돌아가게 한 번 새로 불러옴
export function topicSummaries(topicIds, doneEmoji) {
  return gop(async () => {
    const { page } = await spacePage();
    await page.waitForTimeout(800);
    const out = {};
    let scrolled = false;
    for (let i = 0; i < 15; i++) {
      const rows = await page.locator(TOPICS).evaluateAll((els, e) => els.map((el) => ({
        topicId: el.getAttribute('data-topic-id'),
        replyCount: Number(el.getAttribute('data-reply-count-to-display')) || 0,
        reacted: !!e && [...el.querySelectorAll('[aria-label]')].some((x) => { const l = x.getAttribute('aria-label') || ''; return l.includes(e) && /반응/.test(l); }),
      })), doneEmoji);
      for (const r of rows) if (r.topicId) out[r.topicId] = r;
      if (topicIds.every((id) => out[id])) break;
      const list = page.locator(TOPICS).first();
      if (await list.count()) await list.hover().catch(() => {});
      await page.mouse.wheel(0, -4000);
      await page.waitForTimeout(1200);
      scrolled = true;
    }
    if (scrolled) await page.goto(loadConfig().chatSpaceUrl, { waitUntil: 'domcontentloaded' });
    return out;
  });
}

// 스레드 창 닫기: Esc 로 닫히면 화면을 새로 불러오지 않음 (안 닫히면 새로 불러옴)
async function closeThread(page) {
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(600);
  if (await page.locator(THREAD_VIEW).count().catch(() => 1)) await page.goto(loadConfig().chatSpaceUrl, { waitUntil: 'domcontentloaded' });
}

// 글의 스레드를 읽어 [원글, 답장...] 과 완료 스티커 여부를 돌려줌 (읽기만 함)
export function readThread(ref, doneEmoji) {
  return gop(async () => {
    const { page } = await spacePage();
    await page.waitForTimeout(1000);
    const topic = await findTopic(page, ref);
    const topicId = await topic.getAttribute('data-topic-id');
    const labels = await topic.locator('[aria-label]').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
    const reacted = !!doneEmoji && labels.some((l) => l && l.includes(doneEmoji) && /반응/.test(l));
    const replyCount = Number(await topic.getAttribute('data-reply-count-to-display')) || 0;
    let messages = [];
    let reactedIds = [];
    if (replyCount > 0) {
      await openThread(page, topic);
      messages = mergeRows(await readRows(page));
      if (doneEmoji) reactedIds = await reactedRows(page, doneEmoji);
      await closeThread(page);
    }
    return { topicId, reacted, replyCount, messages, reactedIds };
  });
}

// 스레드에 답장 (승인 후에만 호출). mention 이 있으면 맨 앞에 태그.
export function replyInThread(ref, { mention, text }) {
  return gop(async () => {
    const { page } = await spacePage();
    await page.waitForTimeout(1000);
    const topic = await findTopic(page, ref);
    await openThread(page, topic);
    const before = (await readRows(page)).length;
    const box = page.locator(`${THREAD_VIEW} div[role="textbox"][contenteditable="true"], [data-is-detailed-thread-view="true"][data-group-id] div[role="textbox"][contenteditable="true"]`).last();
    await box.waitFor({ state: 'visible', timeout: 15000 });
    if ((await box.innerText()).replace(/[​\s]/g, '')) throw new Error('스레드 입력칸에 이미 쓰던 글이 있어 멈췄습니다.');
    await box.click();
    if (mention) await typeMention(page, box, mention);
    await typeBodyAndSend(page, box, text, !!mention);
    await page.waitForTimeout(1500);
    const after = (await readRows(page)).length;
    await page.goto(loadConfig().chatSpaceUrl, { waitUntil: 'domcontentloaded' });
    if (after <= before) throw new Error('스레드 답장이 올라갔는지 확인하지 못했습니다. 스페이스를 확인해 주세요.');
    return true;
  });
}

// 스레드 안에서 완료 스티커가 달린 메시지 id 들
function reactedRows(page, emojiName) {
  return page.locator(`${THREAD_VIEW} div[role="group"][data-id]`).evaluateAll((els, e) => els
    .filter((r) => [...r.querySelectorAll('[aria-label]')].some((x) => { const l = x.getAttribute('aria-label') || ''; return l.includes(e) && /반응/.test(l); }))
    .map((r) => r.getAttribute('data-id')), emojiName);
}

// 변호사님 답변 메시지(스레드 안)에 완료 스티커. 이미 있으면 그대로 둠.
// answerIds: 답변을 읽을 때 기억해 둔 메시지 id (없으면 스레드에서 다시 고름: 원글 쓴 사람·직원이 아닌 150자 이상 마지막 글)
export function addReaction(ref, emojiName, answerIds) {
  return gop(async () => {
    const { page } = await spacePage();
    await page.waitForTimeout(1000);
    let step = '스페이스에서 글 찾기';
    lastShot = '';
    try {
    const topic = await findTopic(page, ref);
    step = '스레드 열기';
    await openThread(page, topic);
    try {
      step = '답변 글 찾기';
      let ids = (answerIds || []).filter(Boolean);
      const rows = mergeRows(await readRows(page));
      if (!ids.some((x) => rows.some((m) => m.ids.includes(x)))) {
        const cfg = loadConfig();
        const staff = (cfg.operators || []).map((o) => o.name).filter(Boolean);
        const ans = rows.filter((m, i) => i > 0 && m.uid !== rows[0].uid && !staff.some((n) => (m.name || '').includes(n)) && m.text.length >= 150).pop();
        if (!ans) throw new Error('스레드에서 변호사님 답변 글을 찾지 못해 완료 스티커를 달지 못했습니다.');
        ids = ans.ids;
      }
      const has = async () => (await reactedRows(page, emojiName)).some((x) => ids.includes(x));
      if (await has()) { step = 'done'; return 'already'; }
      const target = page.locator(`${THREAD_VIEW} div[role="group"][data-id="${ids[0]}"]`).first();
      step = '스티커 달기';
      const why = await reactOn(page, target, emojiName);
      if (why !== true) throw new Error(`완료 스티커를 달지 못했습니다 (${why}).`);
      await page.waitForTimeout(2000);
      step = '확인';
      if (!(await has())) throw new Error('스티커를 눌렀지만 답변 글에 달린 것이 보이지 않습니다.');
      step = 'done';
      return 'added';
    } finally {
      // 실패하면 닫기 전에 그 순간 화면을 이 PC data 폴더에 남김 (원인 찾기용, 최근 5장만)
      if (step !== 'done') await failShot(page, 'sticker').catch(() => {});
      await closeThread(page);
    }
    } catch (e) {
      throw new Error(`[${step}] ${e.message}`);
    }
  });
}

let lastShot = '';
export const lastFailShot = () => lastShot;
async function failShot(page, kind) {
  const stamp = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const name = `${kind}-fail-${stamp}.png`;
  await page.screenshot({ path: join(DATA_DIR, name) });
  lastShot = name;
  const old = readdirSync(DATA_DIR).filter((f) => f.startsWith(`${kind}-fail-`)).sort();
  for (const f of old.slice(0, Math.max(0, old.length - 5))) try { unlinkSync(join(DATA_DIR, f)); } catch {}
}

// 글(root)에 마우스를 올려 [반응 추가] (그 글 가로 범위 안의 버튼만) → 검색해서 스티커 선택. 도구 막대가 늦게 뜨거나 다른 글 것을 누를 수 있어 3번까지
async function reactOn(page, root, emojiName) {
  let why = '';
  const search = page.locator('input[aria-label="검색"]').filter({ visible: true }).last();
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.keyboard.press('Escape').catch(() => {});
    // 글 윗부분이 화면 위쪽에 오게 (글이 길면 가운데 맞춤 때 윗부분이 화면 밖으로 나가 아래 글의 버튼을 누르게 됨)
    await root.evaluate((el) => { el.scrollIntoView({ block: 'start' }); let p = el.parentElement; while (p && p.scrollHeight <= p.clientHeight) p = p.parentElement; if (p) p.scrollTop -= 120; }).catch(() => {});
    await page.waitForTimeout(800);
    const bb = await root.boundingBox().catch(() => null);
    if (!bb) return '답변 글이 화면에 안 보임';
    await page.mouse.move(bb.x + 5, Math.max(5, bb.y - 40)); // 잠깐 다른 곳 → 다시 올려야 도구 막대가 새로 뜸
    await page.waitForTimeout(300);
    await page.mouse.move(bb.x + bb.width / 2, bb.y + Math.min(20, bb.height / 2));
    await page.waitForTimeout(1000 + attempt * 500);
    // 이 글 안(윗변 조금 위 ~ 아랫변)에 있는 [반응 추가]만, 그중 글 윗부분(도구 막대)에 가까운 것
    const pos = await page.getByRole('button', { name: '반응 추가' }).evaluateAll((bs) => bs.map((x) => x.getBoundingClientRect()).filter((r) => r.width && r.y > 0 && r.y < innerHeight).map((r) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 })));
    const p = pos.filter((u) => u.y >= bb.y - 30 && u.y <= bb.y + bb.height && u.x >= bb.x - 20 && u.x <= bb.x + bb.width + 20).sort((u, v) => Math.abs(u.y - bb.y) - Math.abs(v.y - bb.y))[0];
    if (!p) { why = `글 옆 [반응 추가] 버튼을 못 찾음 (화면의 버튼 ${pos.length}개)`; continue; }
    await page.mouse.click(p.x, p.y);
    if (!(await search.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false))) { why = '스티커 고르는 창이 안 열림'; continue; }
    await search.fill(emojiName);
    await page.waitForTimeout(1500);
    const item = page.locator(`[role="menuitem"][aria-label=":${emojiName}:"], [role="menuitem"][aria-label*="${emojiName}"]`).filter({ visible: true }).first();
    if (await item.click({ timeout: 8000 }).then(() => true, () => false)) return true;
    why = `스티커 목록에서 "${emojiName}"을 못 찾음`;
  }
  await page.keyboard.press('Escape').catch(() => {});
  return `${why || '알 수 없음'}, 3번 시도`;
}
