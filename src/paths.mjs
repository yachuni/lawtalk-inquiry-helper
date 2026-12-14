import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, mkdirSync, existsSync } from 'node:fs';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = join(ROOT, 'data');
// 주의: 한글 사용자명 PC에서 시스템 임시폴더(8.3 축약경로)를 fs.rmSync 하면 Node가 강제종료됨 → 프로젝트 안 .tmp 사용
export const TMP_DIR = join(ROOT, '.tmp');
export const PROFILE_DIR = join(ROOT, 'chrome-profile');
export const TEMPLATE_DIR = join(ROOT, 'templates');

for (const d of [DATA_DIR, TMP_DIR]) mkdirSync(d, { recursive: true });

// config.local.json(있으면)이 config.json 값을 덮어씀: 개발 PC 시험용. GitHub에 안 올라감.
export function loadConfig() {
  const cfg = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));
  const local = join(ROOT, 'config.local.json');
  if (existsSync(local)) Object.assign(cfg, JSON.parse(readFileSync(local, 'utf8')));
  return cfg;
}
