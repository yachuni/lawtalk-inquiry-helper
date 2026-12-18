// Codex CLI(ChatGPT 계정 로그인)로 GPT 호출. API 키 불필요, 계정 사용량에서 차감.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, TMP_DIR, TEMPLATE_DIR, loadConfig } from './paths.mjs';
import * as criteria from './criteria.mjs';

const CODEX_JS = join(ROOT, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
let seq = 0;

function fill(tpl, vars) {
  return tpl.replace(/\{\{(.+?)\}\}/g, (_, k) => vars[k] ?? '');
}

export function runCodex(prompt, schema, timeoutMs = 180000) {
  const id = `${process.pid}-${Date.now()}-${seq++}`;
  const out = join(TMP_DIR, `out-${id}.txt`);
  const sp = join(TMP_DIR, `schema-${id}.json`);
  const args = [CODEX_JS, 'exec', '--skip-git-repo-check', '--sandbox', 'read-only', '-o', out];
  if (schema) {
    writeFileSync(sp, JSON.stringify(schema));
    args.push('--output-schema', sp);
  }
  args.push('-');
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, args, { cwd: TMP_DIR, stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => {
      clearTimeout(timer);
      let text = '';
      try { text = readFileSync(out, 'utf8').trim(); } catch {}
      for (const f of [out, sp]) { try { unlinkSync(f); } catch {} }
      if (code !== 0 || !text) {
        const lines = err.split('\n').filter((l) => /ERROR|error|login/i.test(l)).slice(-2).join(' | ');
        const hint = /login|auth|401/i.test(err) ? ' (Codex 로그인이 필요합니다: 설치.bat의 로그인 단계를 다시 실행하세요)' : '';
        return reject(new Error(`GPT 호출 실패${hint}: ${lines.slice(0, 300)}`));
      }
      resolve(text);
    });
    p.stdin.end(prompt, 'utf8');
  });
}

const classifySchema = {
  type: 'object',
  properties: {
    category: { type: 'string', enum: ['A', 'B', 'C'] },
    filter: { type: 'string' }, // none 또는 거름 기준에 적힌 종류 이름 (기준은 화면에서 고칠 수 있음)
    filterReason: { type: 'string' },
    fields: { type: 'array', items: { type: 'string' } },
    reason: { type: 'string' },
    summary: { type: 'string' },
  },
  required: ['category', 'filter', 'filterReason', 'fields', 'reason', 'summary'],
  additionalProperties: false,
};

// criteriaText: 시험해 볼 거름 기준 (없으면 지금 저장된 기준)
export async function classify(clientName, content, criteriaText) {
  const tpl = readFileSync(join(TEMPLATE_DIR, '분류지시문.txt'), 'utf8');
  const text = await runCodex(fill(tpl, { 의뢰인: clientName, 문의내용: content, 거름기준: criteriaText || criteria.current() }), classifySchema);
  const r = JSON.parse(text);
  r.filter = String(r.filter || 'none').trim();
  if (!r.filter || /^(none|없음|해당\s*없음|거르지\s*않음)$/i.test(r.filter)) r.filter = 'none';
  return r;
}

// 거를 문의 하나를 분석해 거름 기준을 고친 안을 만듦 (저장은 안 함)
const learnSchema = {
  type: 'object',
  properties: { criteria: { type: 'string' }, change: { type: 'string' }, kind: { type: 'string' }, gist: { type: 'string' } },
  required: ['criteria', 'change', 'kind', 'gist'],
  additionalProperties: false,
};
export async function learnFilter(content, note) {
  const tpl = readFileSync(join(TEMPLATE_DIR, '거름학습지시문.txt'), 'utf8');
  const memo = String(note || '').trim() ? `\n당번 메모 (거를 이유): ${String(note).trim()}\n` : '';
  const text = await runCodex(fill(tpl, { 거름기준: criteria.current(), 문의내용: content, 메모: memo }), learnSchema, 240000);
  return JSON.parse(text);
}

// A유형(회생·파산)이면 고정 문구 속 서울 사무소 번호를 회생팀 번호로
const phoneFor = (cfg, category, text) => (category === 'A' && cfg.phoneA ? text.split(cfg.phone).join(cfg.phoneA) : text);

// 주말 접수(금 18시~토 18시): 공감 인사 + 주말 안내 고정 문구 그대로
export async function draftWeekendMessage(clientName, content, kind = '주말', category) {
  const cfg = loadConfig();
  const tpl = readFileSync(join(TEMPLATE_DIR, '중간안내지시문.txt'), 'utf8');
  const greeting = await runCodex(fill(tpl, { 의뢰인: clientName, 문의내용: content, 법인명: cfg.firmName, 전화번호: cfg.phone }));
  const file = kind === '공휴일' ? '공휴일안내고정문구.txt' : '주말안내고정문구.txt';
  const fixed = phoneFor(cfg, category, readFileSync(join(TEMPLATE_DIR, file), 'utf8').replace(/\r\n/g, '\n').trim());
  return `${greeting.trim()}\n\n${fixed}`;
}

// 거름(서면 작성 요청·실행 요구): 공감 인사 + 거름 안내 고정 문구 그대로 (변호사님께 전달 안 함)
export async function draftFilterMessage(clientName, content, category) {
  const cfg = loadConfig();
  const tpl = readFileSync(join(TEMPLATE_DIR, '중간안내지시문.txt'), 'utf8');
  const greeting = await runCodex(fill(tpl, { 의뢰인: clientName, 문의내용: content, 법인명: cfg.firmName, 전화번호: cfg.phone }));
  const fixed = phoneFor(cfg, category, readFileSync(join(TEMPLATE_DIR, '거름안내고정문구.txt'), 'utf8').replace(/\r\n/g, '\n').trim());
  return `${greeting.trim()}\n\n${fixed}`;
}

// 같은 이름·같은 질문이 다시 들어온 경우: 짧은 인사 + 중복 안내 고정 문구 (GPT 안 씀)
export function draftDupMessage(clientName, category) {
  const cfg = loadConfig();
  const fixed = phoneFor(cfg, category, readFileSync(join(TEMPLATE_DIR, '중복안내고정문구.txt'), 'utf8').replace(/\r\n/g, '\n').trim());
  return `안녕하세요, ${clientName}님. ${cfg.firmName}입니다.\n\n${fixed}`;
}

// later: 토요일 18시 이후~월요일 9시 전(또는 공휴일 18시 이후) 접수 → 첫 문단을 '다음 평일에 답변' 안내로
export async function draftInterimMessage(clientName, content, later = null) {
  const cfg = loadConfig();
  const tpl = readFileSync(join(TEMPLATE_DIR, '중간안내지시문.txt'), 'utf8');
  const greeting = await runCodex(fill(tpl, { 의뢰인: clientName, 문의내용: content, 법인명: cfg.firmName, 전화번호: cfg.phone }));
  // 고정 문구는 GPT를 거치지 않고 파일 내용 그대로 붙임 (한 글자도 바뀌지 않게)
  let fixed = readFileSync(join(TEMPLATE_DIR, '중간안내고정문구.txt'), 'utf8').replace(/\r\n/g, '\n').trim();
  if (later) {
    const line = readFileSync(join(TEMPLATE_DIR, '주말답변안내문구.txt'), 'utf8').trim()
      .replace('{휴일}', later === '월요일' ? '주말' : '휴일').replace('{다음평일}', later);
    const paras = fixed.split('\n\n');
    paras[0] = line;
    fixed = paras.join('\n\n');
  }
  return `${greeting.trim()}\n\n${fixed}`;
}

// A유형(회생·파산)은 회생팀 연락처(phoneA), B·C는 서울 사무소(phone)
const signature = (cfg, category) => `${cfg.firmName}\n상담전화 : ${(category === 'A' && cfg.phoneA) || cfg.phone}`;

// 답변 게재 뒤 보낼 마무리 메시지 (GPT 공감 문장 + 서명 그대로)
export async function draftClosingMessage(clientName, content, answer, category) {
  const cfg = loadConfig();
  const tpl = readFileSync(join(TEMPLATE_DIR, '마무리지시문.txt'), 'utf8');
  const body = await runCodex(fill(tpl, { 의뢰인: clientName, 문의내용: content, 답변: (answer || '').slice(0, 2500), 법인명: cfg.firmName }));
  return `${body.trim()}\n\n${signature(cfg, category)}`;
}

// A유형(회생·파산만): 팀장님이 고쳐 쓸 답변 초안
export async function draftAnswerA(clientName, content) {
  const cfg = loadConfig();
  const tpl = readFileSync(join(TEMPLATE_DIR, 'A답변지시문.txt'), 'utf8');
  return (await runCodex(fill(tpl, { 의뢰인: clientName, 문의내용: content, 법인명: cfg.firmName }), null, 300000)).trim();
}

export function buildSpacePost(vars) {
  const tpl = readFileSync(join(TEMPLATE_DIR, '스페이스등록양식.txt'), 'utf8').replace(/\r\n/g, '\n').replace(/\s+$/, '');
  return fill(tpl, vars);
}
