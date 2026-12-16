// 처리 상태 저장: state.json (문의별 상태, 배정 순번), 처리기록.csv (사람이 보는 기록)
// 3대 운영: 공유 드라이브의 로톡문의_공용 폴더에 둠 (없으면 이 PC의 data). duty.mjs 참고
import { readFileSync, writeFileSync, existsSync, appendFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './paths.mjs';
import { stateDir } from './duty.mjs';

const stateFile = () => join(stateDir(), 'state.json');
const logFile = () => join(stateDir(), '처리기록.csv');

function initialState() {
  const cfg = loadConfig();
  // 첫 배정은 유현 변호사님부터
  const start = Math.max(0, cfg.lawyers.findIndex((l) => l.name === '유현'));
  return { nextLawyerIndex: start, items: {} };
}

export function load() {
  const STATE = stateFile();
  if (!existsSync(STATE)) return initialState();
  // 구글 드라이브가 파일을 바꾸는 순간 읽으면 깨진 내용이 올 수 있어 한 번 더
  try { return JSON.parse(readFileSync(STATE, 'utf8')); } catch { return JSON.parse(readFileSync(STATE, 'utf8')); }
}

export function save(state) {
  const STATE = stateFile();
  const tmp = STATE + '.tmp';
  // rev: 저장할 때마다 1씩. 다음 당번은 구글 드라이브가 이 번호까지 받아 온 뒤에 일을 시작함 (duty.mjs)
  state.rev = (state.rev || 0) + 1;
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  renameSync(tmp, STATE);
}

const csv = (v) => `"${String(v ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;

// 처리기록.csv 는 더 이상 쓰지 않음 (2026-12-16: 기록은 로톡에 다 남으니 공유 드라이브에는 꼭 필요한 것만). 호출하는 곳은 그대로 둠
export function log() {}
function oldLog(row) {
  const LOG = logFile();
  if (!existsSync(LOG)) {
    // 엑셀에서 한글이 깨지지 않도록 BOM
    writeFileSync(LOG, '﻿' + ['처리시각', '의뢰인', '분류', '분야', '배정', '스페이스등록', '중간안내', '접수시각', '게재마감', '로톡ID', '비고'].join(',') + '\n', 'utf8');
  }
  appendFileSync(LOG, [row.at, row.client, row.category, row.fields, row.lawyer, row.posted, row.messaged, row.receivedAt, row.deadline, row.chatId, row.note].map(csv).join(',') + '\n', 'utf8');
}
