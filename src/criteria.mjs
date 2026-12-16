// 질문 거르기 기준: 공유 폴더(로톡문의_공용)의 거름기준.txt 를 세 PC가 같이 씀.
// 없으면 templates\거름기준_기본.txt. 바꿀 때마다 예전 것을 거름기준_예전\ 에 남김 (되돌릴 수 있게)
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync, renameSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { TEMPLATE_DIR } from './paths.mjs';
import { stateDir, label, me } from './duty.mjs';

const file = () => join(stateDir(), '거름기준.txt');
const metaFile = () => join(stateDir(), '거름기준.json');
const histDir = () => join(stateDir(), '거름기준_예전');
export const defaultText = () => readFileSync(join(TEMPLATE_DIR, '거름기준_기본.txt'), 'utf8').replace(/\r\n/g, '\n').trim();

export function current() {
  try {
    const t = readFileSync(file(), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
    if (t) return t;
  } catch {}
  return defaultText();
}

export function info() {
  const custom = existsSync(file());
  let meta = {};
  try { meta = JSON.parse(readFileSync(metaFile(), 'utf8')); } catch {}
  return { text: current(), isDefault: !custom, updatedAt: custom ? meta.at || statSync(file()).mtime.toISOString() : null, updatedBy: custom ? meta.by || '' : '' };
}

function backup() {
  if (!existsSync(file())) return;
  mkdirSync(histDir(), { recursive: true });
  const stamp = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  writeFileSync(join(histDir(), `${stamp}.txt`), readFileSync(file()));
  // 최근 30개만
  const old = readdirSync(histDir()).filter((f) => f.endsWith('.txt')).sort();
  for (const f of old.slice(0, Math.max(0, old.length - 30))) try { unlinkSync(join(histDir(), f)); } catch {}
}

export function save(text) {
  const t = String(text || '').replace(/\r\n/g, '\n').trim();
  if (t.length < 20) throw new Error('기준이 너무 짧아요. 거를 질문과 거르지 않을 질문을 적어 주세요.');
  if (t.length > 6000) throw new Error('기준이 너무 길어요 (6000자 이내).');
  backup();
  writeFileSync(file() + '.tmp', t + '\n', 'utf8');
  renameSync(file() + '.tmp', file());
  writeFileSync(metaFile(), JSON.stringify({ at: new Date().toISOString(), by: label(me()) }), 'utf8');
}

export function reset() {
  backup();
  if (existsSync(file())) unlinkSync(file());
  try { unlinkSync(metaFile()); } catch {}
}
