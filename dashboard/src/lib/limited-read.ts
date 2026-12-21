/** Bound parallel reads across components, dropping queued requests on cancellation. */
export function createLimitedRead(limit: number) {
  const pending: Array<() => void> = [];
  let active = 0;

  return function limitedRead<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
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
      if (active < limit) start();
      else {
        pending.push(start);
        signal.addEventListener('abort', abort, {once:true});
      }
    });
  };
}
