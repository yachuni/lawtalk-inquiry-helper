// 로톡 매니저: 목록·메시지는 로톡 화면이 쓰는 내부 API(읽기)로 가져오고,
// 메시지 발송은 사람이 하듯 화면의 버튼과 입력칸으로 한다.
// 읽기용 탭과 발송용 탭을 분리해 둘이 동시에 돌아도 서로 방해하지 않게 한다.
import { getContext } from './browser.mjs';
import { loadConfig } from './paths.mjs';
import { withLock } from './lock.mjs';

const NEXUS = 'https://nexus.lawtalk.co.kr';
const tabs = { api: null, send: null };

async function tab(kind) {
  const cfg = loadConfig();
  const ctx = await getContext();
  let p = tabs[kind];
  if (!p || p.isClosed()) {
    // 기존 로톡 탭 중 다른 용도로 안 쓰는 것 재사용
    p = ctx.pages().find((x) => x.url().includes('lawtalk.co.kr') && !Object.values(tabs).includes(x)) || (await ctx.newPage());
    tabs[kind] = p;
    if (!p.url().includes('lawtalk.co.kr')) await p.goto(cfg.lawtalkInquiryUrl, { waitUntil: 'domcontentloaded' });
  }
  return p;
}

async function apiGet(path) {
  const page = await tab('api');
  const res = await page.evaluate(async (url) => {
    const r = await fetch(url, { credentials: 'include' });
    let body = null;
    try { body = await r.json(); } catch {}
    return { status: r.status, body };
  }, NEXUS + path);
  if (res.status === 401 || res.status === 403) throw new Error('로톡 로그인이 필요합니다. 전용 크롬 창에서 로톡 매니저에 로그인해 주세요.');
  if (!res.body?.success) throw new Error(`로톡 API 오류 (${res.status}) ${path}`);
  return res.body.data;
}

// 최근 문의 목록(최신 20건)
export async function listChats(search = '') {
  const data = await apiGet(`/lawyer/quick-chats?filter=all&search=${encodeURIComponent(search)}`);
  return data.list;
}

export async function getMessages(chatId) {
  const data = await apiGet(`/lawyer/quick-chats/${chatId}/messages`);
  return data.messages || [];
}

// 같은 의뢰인 이름의 다른 상담(중복·재문의 확인용)
export async function findByClientName(name) {
  const list = await listChats(name);
  return list.filter((c) => c.client?.name === name);
}

// 중간 안내 메시지 발송 (승인 후에만 호출). 새 문의는 [상담 시작하기]를 먼저 눌러야 입력칸이 생긴다.
export function sendMessage(chatId, text) {
  return withLock('lawtalk-send', async () => {
    const page = await tab('send');
    await page.goto(`https://www.lawtalk.co.kr/manager/inquiry/${chatId}?filter=all`, { waitUntil: 'domcontentloaded' });
    const box = page.locator('textarea').last();
    const startBtn = page.getByRole('button', { name: '상담 시작하기', exact: true });

    // 입력칸 또는 [상담 시작하기] 중 먼저 나타나는 것 기다림
    await Promise.race([
      box.waitFor({ state: 'visible', timeout: 15000 }),
      startBtn.waitFor({ state: 'visible', timeout: 15000 }),
    ]).catch(() => {});

    if (!(await box.isVisible().catch(() => false)) && (await startBtn.isVisible().catch(() => false))) {
      await startBtn.click();
      // 확인 창이 뜨는 경우 '확인/시작' 계열 버튼만 누름 (취소·종료는 절대 누르지 않음)
      const dlg = page.locator('[role="dialog"], [role="alertdialog"]').last();
      if (await dlg.isVisible({ timeout: 2000 }).catch(() => false)) {
        const ok = dlg.getByRole('button', { name: /^(확인|시작하기|상담 시작하기|네)$/ }).first();
        if (await ok.isVisible().catch(() => false)) await ok.click();
      }
    }
    try {
      await box.waitFor({ state: 'visible', timeout: 15000 });
    } catch {
      throw new Error('로톡 대화창에 메시지 입력칸이 나타나지 않았습니다. 로톡 화면에서 상담 상태를 직접 확인해 주세요.');
    }
    if (!(await box.isEnabled())) throw new Error('로톡 메시지 입력칸이 비활성 상태입니다. 로톡에서 직접 확인해 주세요.');

    const before = (await getMessages(chatId)).length;
    await box.click();
    await box.fill(text);

    // 입력칸과 같은 영역의 마지막 버튼 = 보내기 버튼
    const sendBtn = box.locator('xpath=ancestor::*[.//button][1]').locator('button').last();
    await sendBtn.waitFor({ state: 'visible', timeout: 5000 });
    const label = ((await sendBtn.innerText().catch(() => '')) + (await sendBtn.getAttribute('aria-label').catch(() => '') || '')).trim();
    if (/종료|차단|삭제|취소/.test(label)) throw new Error(`보내기 버튼을 찾지 못했습니다(찾은 버튼: "${label}"). 안전을 위해 멈췄습니다.`);
    await sendBtn.click();

    // 실제로 올라갔는지 확인
    const head = text.trim().slice(0, 15);
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(700);
      const msgs = await getMessages(chatId);
      if (msgs.length > before && msgs.some((m) => m.senderType === 'lawyer' && m.content?.trim().startsWith(head))) return true;
    }
    throw new Error('로톡 메시지 발송을 확인하지 못했습니다. 로톡 화면에서 발송 여부를 확인해 주세요.');
  });
}
