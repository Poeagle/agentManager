// Shared by speculative warming and cold search reads. Ordinary conversation,
// input and websocket handlers never wait for a history search slot.
const pending = new Set<() => void>();
let active = 0;
export async function withHistoryRead<T>(read: () => Promise<T>): Promise<T> {
  if (active < 4) active++;
  else {
    const busy = () => Object.assign(Error('历史检索繁忙，请稍后重试'), { statusCode: 503 });
    if (pending.size >= 96) throw busy();
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        clearTimeout(timer);
        setImmediate(resolve);
      };
      const timer = setTimeout(() => {
        pending.delete(start);
        reject(busy());
      }, 800);
      pending.add(start);
    });
  }
  try {
    return await read();
  } finally {
    const next = pending.values().next().value;
    if (next) {
      pending.delete(next);
      next();
    } else active--;
  }
}
