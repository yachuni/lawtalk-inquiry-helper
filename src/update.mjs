// GitHub 자동 업데이트: 원격(main)에 새 버전이 있으면 받아서 반영한다.
// data/, chrome-profile/, node_modules/ 등 .gitignore 대상(로그인·기록)은 건드리지 않는다.
// 주의: 이 PC에서 직접 고친 프로그램 파일·문구는 업데이트 때 GitHub 버전으로 덮어써진다.
import { execFileSync, execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, loadConfig } from './paths.mjs';

function git(...args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, windowsHide: true }).trim();
}
function hasGit() {
  try { git('--version'); return true; } catch { return false; }
}

// 폴더가 아직 git 저장소가 아니면 원격에 연결 (zip으로 설치한 경우)
function ensureRepo(repoUrl) {
  if (existsSync(join(ROOT, '.git'))) return;
  git('init', '-q');
  git('remote', 'add', 'origin', repoUrl);
}

export function checkForUpdate({ apply = true } = {}) {
  const cfg = loadConfig();
  if (!cfg.updateRepo) return { ok: false, reason: '업데이트 저장소 설정 없음' };
  // 개발 PC(.dev 파일이 있는 곳)는 작업 중인 내용을 덮어쓰지 않도록 업데이트하지 않음
  if (existsSync(join(ROOT, '.dev'))) return { ok: true, updated: false, reason: '개발 PC' };
  if (!hasGit()) return { ok: false, reason: 'Git이 설치되어 있지 않음' };
  try {
    ensureRepo(cfg.updateRepo);
    git('fetch', '--quiet', 'origin', 'main');
    const remote = git('rev-parse', 'origin/main');
    let local = '';
    try { local = git('rev-parse', 'HEAD'); } catch {}
    if (local === remote) return { ok: true, updated: false };
    if (!apply) return { ok: true, updated: false, available: true };
    // 버전 숫자만 바뀐 package.json 은 다시 설치 안 함 (package-lock.json 이 바뀔 때만)
    let lockChanged = true;
    if (local) {
      try { lockChanged = git('diff', '--name-only', local, remote).split('\n').some((f) => f === 'package-lock.json'); } catch {}
    }
    git('reset', '--hard', '--quiet', 'origin/main');
    try { git('branch', '-M', 'main'); git('branch', '--set-upstream-to=origin/main', 'main'); } catch {}
    if (lockChanged || !existsSync(join(ROOT, 'node_modules'))) {
      execSync('npm install --no-audit --no-fund', { cwd: ROOT, stdio: 'ignore', timeout: 300000, windowsHide: true });
    }
    const msg = git('log', '-1', '--format=%s');
    return { ok: true, updated: true, from: local.slice(0, 7), to: remote.slice(0, 7), message: msg };
  } catch (e) {
    return { ok: false, reason: (e.stderr?.toString() || e.message).slice(0, 300) };
  }
}

// 실행.bat에서 프로그램 시작 전에 직접 호출
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = checkForUpdate();
  console.log(r.updated ? `업데이트 완료: ${r.message}` : r.ok ? '최신 버전입니다.' : `업데이트 확인 건너뜀: ${r.reason}`);
}
