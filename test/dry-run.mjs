// 게시·발송 없이 읽기만 하는 시험 실행.
// 로톡 최근 상담 N건을 읽어 분류·중간안내·스페이스 글 초안을 만들어 화면에 출력한다. state.json도 건드리지 않는다.
import * as lawtalk from '../src/lawtalk.mjs';
import * as gchat from '../src/gchat.mjs';
import * as gpt from '../src/gpt.mjs';
import { fmtKst, deadlineIso } from '../src/core.mjs';

const N = Number(process.argv[2] || 2);
const chats = await lawtalk.listChats();
console.log(`로톡 목록 ${chats.length}건 읽음. 최근 ${N}건으로 시험합니다.\n`);

let names = [];
try { names = await gchat.recentClientNames(); console.log(`스페이스에서 읽은 의뢰인 이름 ${names.length}개: ${names.slice(-8).join(', ')}\n`); }
catch (e) { console.log('스페이스 읽기 실패:', e.message, '\n'); }

for (const c of chats.slice(0, N)) {
  const msgs = await lawtalk.getMessages(c.id);
  // 시험용: 의뢰인의 첫 문의(첫 변호사 답변 전까지)만 사용
  const firstLawyer = msgs.findIndex((m) => m.senderType === 'lawyer');
  const userMsgs = (firstLawyer < 0 ? msgs : msgs.slice(0, firstLawyer)).filter((m) => m.senderType === 'user');
  const content = userMsgs.map((m) => m.content.trim()).join('\n\n');
  const name = c.client.name;
  console.log('='.repeat(60));
  console.log(`${name} | 상태 ${c.status} | 접수 ${fmtKst(c.createdAt)} | 스페이스 중복: ${names.includes(name) ? '있음' : '없음'}`);
  const cls = await gpt.classify(name, content);
  console.log(`분류: ${cls.category} (${cls.fields.join('/')}) - ${cls.reason}`);
  console.log('\n[스페이스 글]\n@(배정 변호사)' + gpt.buildSpacePost({ 시작: fmtKst(c.createdAt), 마감: fmtKst(deadlineIso(c.createdAt), true), 의뢰인: name, 문의내용: content.slice(0, 120) + '…' }));
  if (cls.category !== 'A') console.log('\n[중간 안내]\n' + (await gpt.draftInterimMessage(name, content)));
  console.log();
}
process.exit(0);
