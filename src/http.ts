/** One HTTP attempt on the built-in fetch, and an abortable sleep. */
import { types } from "node:util";
import { type ApiRequest, type ApiResponse, buildUrl, connectionError, requestHeaders } from "./core.ts";
import { clearTimer, setTimer } from "./time.ts";

/**
 * Send once and read the whole body. Rejects with a MailFetchConnectionError, or with the reason of `signal`.
 * `readTimeout` is the longest silence in ms, not the total: the headers and every chunk start it again.
 */
export async function send(
  baseUrl: string,
  apiKey: string,
  request: ApiRequest,
  readTimeout: number,
  signal: AbortSignal,
): Promise<ApiResponse> {
  signal.throwIfAborted();
  const attempt = new AbortController();
  const onAbort = () => attempt.abort(signal.reason);
  signal.addEventListener("abort", onAbort);
  let silent = false;
  const timer = setTimer(() => {
    silent = true;
    attempt.abort();
  }, readTimeout);
  try {
    const response = await fetch(buildUrl(baseUrl, request), {
      method: request.method,
      headers: requestHeaders(request, apiKey),
      body: request.body ?? null,
      redirect: "manual",
      signal: attempt.signal,
    });
    timer.refresh();
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body ?? []) {
      timer.refresh();
      chunks.push(chunk);
    }
    return { status: response.status, headers: response.headers, body: Buffer.concat(chunks) };
  } catch (error) {
    signal.throwIfAborted();
    const reason = silent ? `no answer for ${readTimeout / 1000} seconds` : describe(error);
    throw connectionError(request, reason, [apiKey]);
  } finally {
    clearTimer(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

/** fetch says only "fetch failed": the reason is in its cause, or in the first error of an AggregateError. */
function describe(error: unknown): string {
  // No instanceof: in Jest the errors of fetch come from another realm.
  let inner = error;
  if (types.isNativeError(inner) && types.isNativeError(inner.cause)) inner = inner.cause;
  if (types.isNativeError(inner) && "errors" in inner && Array.isArray(inner.errors)) inner = inner.errors[0];
  if (!types.isNativeError(inner)) return "the connection failed";
  const code = (inner as NodeJS.ErrnoException).code;
  return code ? `${code}: ${inner.message}` : inner.message;
}

/** Resolve after `ms`; reject at once with the reason of `signal`. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimer(timer);
      reject(signal.reason);
    };
    const timer = setTimer(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
