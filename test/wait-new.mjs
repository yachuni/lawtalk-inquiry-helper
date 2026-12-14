// 개발용: 지금 대기 중인 것 말고 "새로" 처리 대기에 올라오는 문의가 생길 때까지 기다린다.
const base = 'http://127.0.0.1:3939';
const get = async () => (await fetch(base + '/api/state')).json();
const isPending = (i) => ['ready', 'error'].includes(i.state);
const seen = new Set((await get()).items.filter(isPending).map((i) => i.id));
let n = 0;
for (;;) {
  await new Promise((r) => setTimeout(r, 60000));
  let s;
  try { s = await get(); } catch { console.log('SERVER_DOWN'); process.exit(1); }
  if (++n % 3 === 0) fetch(base + '/api/scan', { method: 'POST' }).catch(() => {});
  if (s.lastError) { console.log('ERROR', s.lastError); process.exit(0); }
  const fresh = s.items.filter((i) => isPending(i) && !seen.has(i.id));
  if (fresh.length) {
    for (const i of fresh) console.log(`NEW ${i.client} ${i.category} ${i.state}`);
    process.exit(0);
  }
}
