// 구글챗 로톡상담 스페이스: 기존 글 확인(중복 체크) + 새 글 게시(승인 후)
import { getPage } from './browser.mjs';
import { loadConfig } from './paths.mjs';
import { withLock } from './lock.mjs';

async function spacePage() {
  const cfg = loadConfig();
  const page = await getPage(cfg.chatSpaceUrl, { navigate: false });
  if (!page.url().includes(new URL(cfg.chatSpaceUrl).pathname)) {
    await page.goto(cfg.chatSpaceUrl, { waitUntil: 'domcontentloaded' });
  }
  if (page.url().includes('accounts.google.com')) {
    throw new Error('구글 로그인이 필요합니다. 전용 크롬 창에서 성지현 팀장님 계정으로 로그인해 주세요.');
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
  return withLock('gchat', async () => {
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
  return withLock('gchat', async () => {
    const { page, box } = await spacePage();
    const before = (await box.innerText()).trim();
    if (before) throw new Error('구글챗 입력칸에 이미 쓰던 글이 있어 멈췄습니다. 입력칸을 비운 뒤 다시 승인해 주세요.');
    await box.click();

    // 1) 멘션: "@" 후 이름을 천천히 입력해야 자동완성 목록이 뜸 → "이름 변호사" 항목 선택
    await page.keyboard.type('@', { delay: 100 });
    await page.waitForTimeout(800);
    for (const ch of mentionQuery) await page.keyboard.type(ch, { delay: 150 });
    const option = page.locator('li[role="option"]').filter({ hasText: `${mentionQuery} 변호사` }).first();
    try {
      await option.waitFor({ state: 'visible', timeout: 10000 });
      await option.click();
    } catch {
      await clearBox(page, box);
      throw new Error(`구글챗 자동완성에서 "${mentionQuery} 변호사"를 찾지 못해 등록을 멈췄습니다. (config.json의 mention 값 확인)`);
    }
    await page.waitForTimeout(500);
    if ((await box.locator('[data-member-id^="user/"]').count()) === 0) {
      await clearBox(page, box);
      throw new Error('멘션 태그가 들어가지 않아 등록을 멈췄습니다.');
    }

    // 2) 본문: 줄바꿈은 Shift+Enter (Enter는 전송)
    const lines = body.split('\n');
    for (const line of lines) {
      await page.keyboard.press('Shift+Enter');
      if (line) await page.keyboard.insertText(line);
    }
    await page.waitForTimeout(400);

    // 3) 전송 후 입력칸이 비었는지 확인
    await page.keyboard.press('Enter');
    await page.waitForTimeout(2500);
    const left = (await box.innerText()).replace(/[​\s]/g, '');
    if (left.length > 0) throw new Error('구글챗 전송을 확인하지 못했습니다. 스페이스 화면을 확인해 주세요.');
    return true;
  });
}
