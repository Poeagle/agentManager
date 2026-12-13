// Showing all permission rows still limits concurrent requests to access endpoints.
const pending: Array<() => void> = [];
let active = 0;

export function readTablePermission<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      const index = pending.indexOf(start);
      if (index >= 0) pending.splice(index, 1);
      reject(signal.reason);
    };

    function start() {
      signal.removeEventListener('abort', abort);
      active++;
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return read();
      }).then(resolve, reject).finally(() => {
        active--;
        pending.shift()?.();
      });
    }

    if (signal.aborted) return reject(signal.reason);
    if (active < 10) start();
    else {
      pending.push(start);
      signal.addEventListener('abort', abort, {once:true});
    }
  });
}
