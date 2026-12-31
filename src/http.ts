export interface TextResponse { status: number; ok: boolean; headers: Headers; body: string }

// fetch with a limit on the whole exchange, including reading the body, so one
// hanging connection cannot use up a function's running time.
export async function fetchText(url: string, init: RequestInit, timeoutMs: number): Promise<TextResponse> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`No answer from ${new URL(url).host} within ${timeoutMs / 1000}s`)),
    timeoutMs,
  );
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    return { status: res.status, ok: res.ok, headers: res.headers, body: await res.text() };
  } finally {
    clearTimeout(timer);
  }
}

// The same limit for library calls that cannot be aborted.
export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: no answer within ${timeoutMs / 1000}s`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
  }
}
