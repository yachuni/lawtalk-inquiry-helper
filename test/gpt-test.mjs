// Codex CLI(ChatGPT 계정)로 분류 + 중간 안내 문구 생성 테스트
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const codexJs = join(root, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');

// 주의: Windows 한글 사용자명의 8.3 축약 임시경로에서 fs.rmSync(recursive)가 Node를 강제종료시킴 → 프로젝트 내 .tmp 사용
const tmpRoot = join(root, '.tmp');
mkdirSync(tmpRoot, { recursive: true });
let seq = 0;

function runCodex(prompt, schema) {
  const dir = tmpRoot;
  const id = `${process.pid}-${Date.now()}-${seq++}`;
  const out = join(dir, `out-${id}.txt`);
  const sp = join(dir, `schema-${id}.json`);
  const args = [codexJs, 'exec', '--skip-git-repo-check', '--sandbox', 'read-only', '-o', out];
  if (schema) {
    writeFileSync(sp, JSON.stringify(schema));
    args.push('--output-schema', sp);
  }
  args.push('-');
  return new Promise((resolve, reject) => {
    const t = Date.now();
    const p = spawn(process.execPath, args, { cwd: dir, stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => {
      const sec = Math.round((Date.now() - t) / 1000);
      let text = '';
      try { text = readFileSync(out, 'utf8').trim(); } catch {}
      for (const f of [out, sp]) { try { unlinkSync(f); } catch {} }
      if (code !== 0 || !text) return reject(new Error(`codex 실패(exit ${code}): ${err.split('\n').filter((l) => l.includes('ERROR')).slice(-2).join(' | ').slice(0, 400)}`));
      resolve({ text, sec });
    });
    p.stdin.end(prompt, 'utf8');
  });
}

const classifySchema = {
  type: 'object',
  properties: {
    category: { type: 'string', enum: ['A', 'B', 'C'] },
    fields: { type: 'array', items: { type: 'string' } },
    reason: { type: 'string' },
  },
  required: ['category', 'fields', 'reason'],
  additionalProperties: false,
};

const classifyPrompt = (q) => `너는 법무법인의 로톡 상담 문의 분류 담당이다. 아래 문의를 읽고 분류하라.
- A: 개인회생·개인파산·면책 등 회생/파산 관련 질문만 있음
- B: 회생/파산 질문과 그 밖의 법률 질문(민사·형사·가사·행정 등)이 함께 있음
- C: 회생/파산과 관련 없는 질문
fields에는 해당 법률분야(예: 회생, 파산, 민사, 형사, 가사)를, reason에는 한국어 한 문장 근거를 넣어라.
도구를 쓰지 말고 바로 답하라.

문의:
${q}`;

const notePrompt = (name, q) => `너는 법무법인 법승의 로톡 상담 담당 직원이다. 아래 빠른문의를 남긴 의뢰인에게 보낼 중간 안내 메시지를 써라.
- 의뢰인 상황에 공감하는 따뜻한 한두 문장으로 시작
- 담당 변호사님이 문의 내용을 검토 중이며 곧 답변드린다는 안내
- 급한 경우 유선으로 문의해 달라는 안내 (전화번호 자리는 [대표번호]로 둘 것)
- 법률적 판단이나 결론은 절대 쓰지 말 것
- 존댓말, 4~6문장, 메시지 본문만 출력
도구를 쓰지 말고 바로 답하라.

의뢰인: ${name}
문의: ${q}`;

const samples = [
  ['홍길동', '개인회생 인가 받고 3년째 변제 중인데 실직해서 변제금을 못 내고 있습니다. 변제계획 변경이 가능한가요?'],
  ['김영희', '파산 신청을 고민 중입니다. 그리고 전 남편이 양육비를 1년째 안 주는데 이것도 같이 해결할 수 있을까요?'],
  ['이철수', '건물 안 화장실에서 문을 열어두려고 놓은 말통에 걸려 넘어져서 이가 깨졌습니다. 배상 가능한가요?'],
];

const mode = process.argv[2] || 'classify';
for (const [name, q] of samples) {
  try {
    if (mode === 'classify') {
      const { text, sec } = await runCodex(classifyPrompt(q), classifySchema);
      console.log(`[${sec}초] ${q.slice(0, 30)}...\n  → ${text}\n`);
    } else {
      const { text, sec } = await runCodex(notePrompt(name, q));
      console.log(`[${sec}초] ${name}: ${q.slice(0, 30)}...\n${text}\n---`);
    }
  } catch (e) {
    console.log(`${q.slice(0, 30)}... → ${e.message}\n`);
  }
}
