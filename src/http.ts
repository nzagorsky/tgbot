export function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function id(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export class ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly retryMs = 0,
  ) {
    super("External service unavailable");
  }
}

export async function jsonRequest(
  fetcher: typeof fetch,
  url: string | URL,
  options: RequestInit,
  timeout: number,
  signal?: AbortSignal,
  maxBytes = 1024 * 1024,
): Promise<unknown> {
  const deadline = AbortSignal.timeout(timeout);
  const response = await fetcher(url, {
    ...options,
    redirect: "error",
    signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
  });
  if (!response.ok && response.status !== 429) {
    void response.body?.cancel().catch(() => {});
    throw new ServiceError(response.status);
  }
  if (response.status !== 429) return readJson(response, maxBytes);
  const retry = response.headers.get("retry-after");
  const headerDelay =
    retry && /^\d+$/.test(retry)
      ? Number(retry) * 1000
      : retry
        ? Date.parse(retry) - Date.now()
        : 0;
  const details = record(await readJson(response, 16384).catch(() => null));
  const seconds = record(details.parameters).retry_after;
  const bodyDelay = id(seconds) ? seconds * 1000 : 0;
  throw new ServiceError(429, Math.max(0, headerDelay || 0, bodyDelay));
}

async function readJson(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing response body");
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("External response too large");
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } finally {
    // Cancel after parse errors or a size limit without delaying the caller.
    void reader.cancel().catch(() => {});
  }
}
