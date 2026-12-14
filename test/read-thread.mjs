// 개발용(읽기 전용): 의뢰인 이름의 스페이스 글 스레드를 읽어 출력. 아무것도 쓰지 않음.
if (!process.argv[2]) { console.log('사용법: node test/read-thread.mjs <의뢰인 이름>'); process.exit(0); }
import { readThread } from '../src/gchat.mjs';
import { loadConfig } from '../src/paths.mjs';
const r = await readThread({ client: process.argv[2] }, loadConfig().doneEmoji);
console.log(`topic=${r.topicId} reacted=${r.reacted} replies=${r.replyCount}`);
for (const m of r.messages) console.log(`\n[${m.name}] quoted=${m.quoted} mentions=${m.mentions.join(',')} len=${m.text.length}\n${m.text.slice(0, 160)}${m.text.length > 160 ? ' …' : ''}`);
process.exit(0);
