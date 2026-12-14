// 처리 상태 저장: data/state.json (문의별 상태, 배정 순번), data/처리기록.csv (사람이 보는 기록)
import { readFileSync, writeFileSync, existsSync, appendFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, loadConfig } from './paths.mjs';

const STATE = join(DATA_DIR, 'state.json');
const LOG = join(DATA_DIR, '처리기록.csv');

function initialState() {
  const cfg = loadConfig();
  // 첫 배정은 유현 변호사님부터
  const start = Math.max(0, cfg.lawyers.findIndex((l) => l.name === '유현'));
  return { nextLawyerIndex: start, items: {} };
}

export function load() {
  if (!existsSync(STATE)) return initialState();
  return JSON.parse(readFileSync(STATE, 'utf8'));
}

export function save(state) {
  const tmp = STATE + '.tmp';
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  renameSync(tmp, STATE);
}

const csv = (v) => `"${String(v ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;

export function log(row) {
  if (!existsSync(LOG)) {
    // 엑셀에서 한글이 깨지지 않도록 BOM
    writeFileSync(LOG, '﻿' + ['처리시각', '의뢰인', '분류', '분야', '배정', '스페이스등록', '중간안내', '접수시각', '게재마감', '로톡ID', '비고'].join(',') + '\n', 'utf8');
  }
  appendFileSync(LOG, [row.at, row.client, row.category, row.fields, row.lawyer, row.posted, row.messaged, row.receivedAt, row.deadline, row.chatId, row.note].map(csv).join(',') + '\n', 'utf8');
}
