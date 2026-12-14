// 같은 브라우저 탭을 두 작업이 동시에 만지지 않도록 하는 간단한 순서 잠금
const chains = new Map();
export function withLock(key, fn) {
  const prev = chains.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  chains.set(key, next.catch(() => {}));
  return next;
}
