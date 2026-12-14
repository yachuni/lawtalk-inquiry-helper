// 전용 크롬 프로필(chrome-profile)을 디버그 포트로 띄우고 Playwright로 연결한다.
// 일반 크롬 실행이라 구글 로그인이 막히지 않고, 평소 쓰는 크롬과 분리된다.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { PROFILE_DIR, loadConfig } from './paths.mjs';

let browser = null;

async function cdpAlive(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

export async function ensureChrome(startUrls = []) {
  const cfg = loadConfig();
  if (await cdpAlive(cfg.debugPort)) return;
  const candidates = [
    cfg.chromePath,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
  ];
  const chromePath = candidates.find((p) => p && existsSync(p));
  if (!chromePath) throw new Error('크롬을 찾을 수 없습니다. 크롬을 설치하거나 config.json의 chromePath를 확인해 주세요.');
  const args = [
    `--remote-debugging-port=${cfg.debugPort}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    ...startUrls,
  ];
  const p = spawn(chromePath, args, { detached: true, stdio: 'ignore' });
  p.unref();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await cdpAlive(cfg.debugPort)) return;
  }
  throw new Error('전용 크롬이 시작되지 않았습니다. 이미 같은 프로필의 크롬 창이 열려 있다면 모두 닫고 다시 실행하세요.');
}

export async function getContext() {
  const cfg = loadConfig();
  if (!browser || !browser.isConnected()) {
    await ensureChrome();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cfg.debugPort}`);
  }
  return browser.contexts()[0];
}

// host가 같은 탭이 있으면 재사용, 없으면 새 탭
export async function getPage(url, { navigate = true } = {}) {
  const ctx = await getContext();
  const host = new URL(url).host;
  let page = ctx.pages().find((p) => {
    try { return new URL(p.url()).host === host; } catch { return false; }
  });
  if (!page) {
    page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
  } else if (navigate && !page.url().startsWith(url)) {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
  }
  return page;
}
