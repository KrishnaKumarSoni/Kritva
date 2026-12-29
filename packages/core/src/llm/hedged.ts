/**
 * Backup requests for a live call. A request that usually takes under a second now and then takes many: the
 * provider is slow, or the connection stalls. Waiting for it is a silence on the phone, so another goes out
 * when it is late, and the first answer counts.
 */
export interface HedgeOptions {
  /** When each request goes out, in milliseconds from now. A failure sends the next one at once. */
  starts: number[];
  /** Give up on all of them after this long. */
  timeoutMs: number;
}

/** Runs the requests; the others are cancelled once one answers. The one that answered is never cancelled. */
export function hedged<T>(call: (signal: AbortSignal) => Promise<T>, { starts, timeoutMs }: HedgeOptions): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const open = new Map<number, AbortController>();
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    let next = 0;
    let over = false;
    const finish = (winner: number | null) => {
      over = true;
      for (const timer of timers) clearTimeout(timer);
      for (const [i, one] of open) if (i !== winner) one.abort();
    };
    const launch = () => {
      if (over || next >= starts.length) return;
      const mine = next;
      next += 1;
      const stop = new AbortController();
      open.set(mine, stop);
      call(stop.signal).then(
        (value) => {
          if (over) return;
          finish(mine);
          resolve(value);
        },
        (error: unknown) => {
          open.delete(mine);
          if (over) return;
          if (next < starts.length) launch();
          else if (open.size === 0) {
            finish(null);
            reject(error);
          }
        },
      );
    };
    timers.push(setTimeout(() => {
      if (over) return;
      finish(null);
      reject(new Error("No answer in time."));
    }, timeoutMs));
    starts.forEach((ms, i) => {
      if (ms <= 0) launch();
      else timers.push(setTimeout(() => { if (next <= i) launch(); }, ms));
    });
  });
}
