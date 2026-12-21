/** One HTTP attempt, and an abortable sleep. */
import { types } from "node:util";
import { type ApiRequest, type ApiResponse, buildUrl, connectionError, requestHeaders } from "./core.ts";
import { type Answer, chooseProxy, socketFetch } from "./proxy.ts";
import { clearTimer, setTimer } from "./time.ts";

/**
 * Send once and read the whole body. Rejects with a MailFetchConnectionError, or with the reason of `signal`.
 * `fresh` opens a new connection. On Node 26 fetch talks HTTP/2 and keeps one connection for everything: if that one died
 * silently, every attempt would go into it. So the first try of a short request uses fetch, a wait and every retry do not.
 * `readTimeout` is the longest silence in ms, not the total: the headers and every chunk start it again.
 */
export async function send(
  baseUrl: string,
  apiKey: string,
  request: ApiRequest,
  readTimeout: number,
  signal: AbortSignal,
  fresh = false,
): Promise<ApiResponse> {
  signal.throwIfAborted();
  const url = buildUrl(baseUrl, request);
  const { configured, proxy, secrets } = chooseProxy(new URL(url), process.env);
  const attempt = new AbortController();
  const onAbort = () => attempt.abort(signal.reason);
  signal.addEventListener("abort", onAbort);
  let silent = false;
  const timer = setTimer(() => {
    silent = true;
    attempt.abort();
  }, readTimeout);
  try {
    const init = {
      method: request.method,
      headers: requestHeaders(request, apiKey),
      body: request.body ?? null,
      signal: attempt.signal,
    };
    const response: Answer =
      configured || fresh
        ? await socketFetch(url, init, proxy)
        : await fetch(url, { ...init, redirect: "manual" });
    timer.refresh();
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body ?? []) {
      timer.refresh();
      chunks.push(chunk);
    }
    // A body without a length ends with its connection: node:http also ends it normally when we aborted it.
    attempt.signal.throwIfAborted();
    return { status: response.status, headers: response.headers, body: Buffer.concat(chunks) };
  } catch (error) {
    signal.throwIfAborted();
    const reason = silent ? `no answer for ${readTimeout / 1000} seconds` : describe(error);
    throw connectionError(request, reason, [apiKey, ...secrets]);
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
    }, Math.ceil(ms)); // a timer drops the fraction and would end before the deadline
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
