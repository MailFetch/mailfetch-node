/** What the SDK knows about the API, without any I/O: requests, validation, errors and the retry decision. */
import { randomInt } from "node:crypto";
import {
  APIError,
  AuthenticationError,
  ConflictError,
  LimitReachedError,
  MailFetchConnectionError,
  MailFetchError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  ValidationError,
} from "./errors.ts";
import type { Me } from "./models.ts";
import { VERSION } from "./version.ts";

export const DEFAULT_BASE_URL = "https://api.mailfetch.dev";
export const CLOSED_MESSAGE = "the client is closed";
export const READ_TIMEOUT = 30_000; // ms without a byte, every request except wait

const MAX_ATTEMPTS = 3;
const BACKOFF = [500, 1000]; // ms before attempt 2 and 3 after a cut connection or a 5xx
const DEFAULT_RETRY_AFTER = 1; // s, for a 429 without retry_after
const MAX_RETRY_AFTER = 60; // s; a 429 that asks for more is thrown to the caller

const TAG_PATTERN = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/;
const TAG_MAX_LENGTH = 40;
const RANDOM_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const RANDOM_LENGTH = 8;

const ERROR_CLASSES: Record<number, typeof APIError> = {
  401: AuthenticationError,
  402: LimitReachedError,
  403: PermissionDeniedError,
  404: NotFoundError,
  409: ConflictError,
  422: ValidationError,
  429: RateLimitError,
};

/** Python refuses an unknown keyword. Here it would be ignored, and the call would do something else than asked. */
export function checkOptions(options: object, names: readonly string[]): void {
  if (!isPlainObject(options)) {
    throw new TypeError(`options must be an object with: ${names.join(", ")}`);
  }
  for (const name of Object.keys(options)) {
    if (!names.includes(name)) {
      throw new TypeError(`unknown option ${JSON.stringify(name)}; known: ${names.join(", ")}`);
    }
  }
}

/** Not a Promise (a forgotten await), Map, Date or array. Without instanceof: in Jest, objects have another realm. */
function isPlainObject(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

// ---------------------------------------------------------------- requests and responses

export interface ApiRequest {
  readonly method: "GET" | "POST" | "DELETE";
  /** Already encoded. */
  readonly path: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** false: never sent again after a cut connection or a 5xx, because it may have been done. */
  readonly resend?: false;
  /** Added to the connection error of a request that is not resent. */
  readonly note?: string;
}

export interface ApiResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Uint8Array;
}

export function buildUrl(baseUrl: string, request: ApiRequest): string {
  const query = Object.entries(request.params ?? {}).map(
    ([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`,
  );
  return baseUrl + request.path + (query.length > 0 ? `?${query.join("&")}` : "");
}

export function requestHeaders(request: ApiRequest, apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "User-Agent": `mailfetch-node/${VERSION}`,
    Accept: "application/json",
  };
  if (request.body !== undefined) headers["Content-Type"] = "application/json";
  return headers;
}

export function resolveApiKey(apiKey: string | null | undefined, fromEnv: string | undefined): string {
  if (apiKey != null && typeof apiKey !== "string") throw new TypeError("apiKey must be a string");
  const key = (apiKey ?? fromEnv ?? "").trim();
  if (!key) throw new MailFetchError("No API key: pass apiKey or set MAILFETCH_KEY.");
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new MailFetchError("The API key contains characters that cannot be sent in a header.");
  }
  return key;
}

/** The errors do not repeat the URL: it can hold a password. */
export function checkBaseUrl(baseUrl: string): string {
  const url = typeof baseUrl === "string" && URL.canParse(baseUrl) ? new URL(baseUrl) : null;
  if (!url || !/^https?:\/\//.test(baseUrl) || /[?#\s]/.test(baseUrl)) {
    throw new TypeError("baseUrl must be an http(s) URL without query");
  }
  if (url.username || url.password) throw new TypeError("baseUrl must not contain a user or password");
  return baseUrl.replace(/\/+$/, "");
}

export const meRequest: ApiRequest = { method: "GET", path: "/v1/me" };
export const domainsRequest: ApiRequest = { method: "GET", path: "/v1/domains" };

// ---------------------------------------------------------------- addresses

/** Throw unless `<tag>-<8 random>` is a valid tag (1-40 characters, a-z 0-9 - _, inner dots). */
export function checkTag(tag: string): void {
  if (typeof tag !== "string") throw new TypeError(`tag must be a string, not ${typeof tag}`);
  if (!tag) throw new TypeError("tag must not be empty");
  const longest = TAG_MAX_LENGTH - RANDOM_LENGTH - 1;
  const shown = JSON.stringify(tag);
  if (tag.length > longest) throw new TypeError(`tag ${shown} is too long: at most ${longest} characters`);
  if (!TAG_PATTERN.test(`${tag}-0`)) {
    throw new TypeError(`tag ${shown} is not valid: use a-z, 0-9, - and _, and single dots inside`);
  }
}

/** `<tag>-<8 random a-z0-9>.<account code>@<domain>`; the domain defaults to the account's first one. */
export function makeAddress(tag: string, me: Me, domain: string | null | undefined): string {
  const chosen = domain ?? me.domains[0];
  if (chosen === undefined) throw new MailFetchError("The account has no mail domains.");
  if (!me.domains.includes(chosen)) {
    throw new TypeError(`domain ${JSON.stringify(chosen)} is not one of your mail domains (see domains())`);
  }
  let random = "";
  for (let i = 0; i < RANDOM_LENGTH; i++) random += RANDOM_ALPHABET[randomInt(RANDOM_ALPHABET.length)];
  return `${tag}-${random}.${me.accountCode}@${chosen}`;
}

// ---------------------------------------------------------------- errors and retries

/** null for 2xx; otherwise the APIError, also for a body that is not our JSON (a proxy's 502). */
export function errorFromResponse(response: ApiResponse): APIError | null {
  const { status, headers } = response;
  if (status >= 200 && status < 300) return null;
  let data: { error?: Record<string, unknown>; request_id?: unknown } | null = null;
  try {
    data = JSON.parse(new TextDecoder().decode(response.body));
  } catch {
    // not our JSON
  }
  const detail = data?.error;
  const requestId = typeof data?.request_id === "string" ? data.request_id : headers.get("x-request-id");
  const ErrorClass = ERROR_CLASSES[status] ?? APIError;
  if (typeof detail?.code === "string") {
    const message = String(detail.message ?? "");
    const retryAfter = secondsOrNull(detail.retry_after);
    return new ErrorClass(status, detail.code, message, Boolean(detail.retryable), requestId, retryAfter);
  }
  const message = `HTTP ${status} without a MailFetch error body`;
  const retryable = status === 429 || status >= 500;
  const retryAfter = secondsOrNull(headers.get("retry-after"));
  return new ErrorClass(status, `http_${status}`, message, retryable, requestId, retryAfter);
}

/** null and "" are unknown, not 0. */
function secondsOrNull(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/** Milliseconds to sleep before sending `request` again after `attempt` failed with `error`, or null. */
export function retryDelay(request: ApiRequest, attempt: number, error: MailFetchError): number | null {
  if (attempt >= MAX_ATTEMPTS) return null;
  if (error instanceof RateLimitError) {
    const seconds = error.retryAfter ?? DEFAULT_RETRY_AFTER;
    return seconds <= MAX_RETRY_AFTER ? seconds * 1000 : null;
  }
  if (request.resend === false) return null;
  const cut = error instanceof MailFetchConnectionError;
  const serverError = error instanceof APIError && error.status >= 500 && error.retryable;
  return cut || serverError ? (BACKOFF[attempt - 1] ?? null) : null;
}

/** The connection error for a failed fetch, with the secrets masked. */
export function connectionError(
  request: ApiRequest,
  reason: string,
  secrets: readonly string[],
): MailFetchConnectionError {
  const note = request.note ? `. ${request.note}` : "";
  return new MailFetchConnectionError(redact(`${request.method} ${request.path}: ${reason}${note}`, secrets));
}

export function redact(text: string, secrets: readonly string[]): string {
  const longestFirst = secrets.filter(Boolean).sort((a, b) => b.length - a.length);
  return longestFirst.reduce((result, secret) => result.replaceAll(secret, "***"), text);
}
