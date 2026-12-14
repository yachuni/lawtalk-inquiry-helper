// 개발용(읽기 전용): 의뢰인 이름으로 로톡 문의를 찾아 메시지 흐름을 출력
import { findByClientName, getMessages } from '../src/lawtalk.mjs';
for (const name of process.argv.slice(2)) {
  const chats = await findByClientName(name);
  for (const c of chats.slice(0, 1)) {
    console.log(`\n=== ${name} id=${c.id} status=${c.status} lawyerMsgs=${c.lawyerMessageCount} keys=${Object.keys(c).join(',')}`);
    const msgs = await getMessages(c.id);
    for (const m of msgs) console.log(`[${m.senderType}] ${m.createdAt} type=${m.type ?? m.messageType ?? ''} len=${(m.content||m.text||'').length}\n${(m.content||m.text||JSON.stringify(m)).slice(0, 400)}\n`);
  }
}
process.exit(0);
