export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

// Runs fn up to `attempts` times, waiting delayMs, 2×delayMs, … between tries.
export async function withRetry<T>(fn: () => Promise<T>, attempts = 3, delayMs = 1000): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts) throw err;
      await sleep(delayMs * i);
    }
  }
}
