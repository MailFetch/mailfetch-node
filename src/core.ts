/** What the SDK knows about the API, without any I/O: requests, validation, errors and the retry decision. */
import { randomInt } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { types } from "node:util";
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
  WaitTimeoutError,
} from "./errors.ts";
import type { Me, Message } from "./models.ts";
import { VERSION } from "./version.ts";

export const DEFAULT_BASE_URL = "https://api.mailfetch.dev";
export const CLOSED_MESSAGE = "the client is closed";
export const READ_TIMEOUT = 30_000; // ms without a byte, every request except wait

const MAX_ATTEMPTS = 3;
const BACKOFF = [500, 1000]; // ms before attempt 2 and 3 after a cut connection or a 5xx
const DEFAULT_RETRY_AFTER = 1000; // ms, for a 429 without retry_after
const MAX_RETRY_AFTER = 60_000; // ms; a 429 that asks for more is thrown to the caller

export const WAIT_READ_MARGIN = 15_000; // ms; the read timeout of a wait request is the asked wait plus this
const MAX_WAIT_PER_REQUEST = 60; // s, the limit of the API
const WAIT_RETRY_DELAY = 1000; // ms after a cut connection or a 5xx during wait
const MAX_PAGE_SIZE = 100;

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
  /** Extra headers of this request; they replace the defaults. */
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ApiResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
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
    "Accept-Encoding": "identity", // nothing here can decompress
  };
  if (request.body !== undefined) headers["Content-Type"] = "application/json";
  return { ...headers, ...request.headers };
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

/** The parameters that are given. Only strings: a forgotten await would search for "[object Promise]". */
function query(params: Record<string, string | null | undefined>): Record<string, string> {
  const given: Record<string, string> = {};
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") throw new TypeError(`${name} must be a string, not ${typeof value}`);
    given[name] = value;
  }
  return given;
}

function required(value: string, name: string): string {
  if (typeof value !== "string" || !value) throw new TypeError(`${name} must be a non-empty string`);
  return value;
}

/** An id in a path. "." and ".." would be dropped from the URL, and the request would mean something else. */
function segment(value: string, name: string): string {
  if (/^\.\.?$/.test(required(value, name))) throw new TypeError(`${name} is not valid`);
  return encodeURIComponent(value);
}

export interface MessageFilter {
  /** Only messages sent to this exact address. */
  to?: string | undefined;
  /** Only messages with this exact tag. */
  tag?: string | undefined;
  domain?: string | undefined;
  from?: string | undefined;
  subject?: string | undefined;
  /** Only messages received at this time or later. */
  since?: Date | undefined;
}

/** `since` comes from formatSince(). */
export function listMessagesRequest(
  filter: MessageFilter,
  since: string | undefined,
  size: number,
  cursor: string | null,
): ApiRequest {
  const { to, tag, domain, from, subject } = filter;
  const params = query({ to, tag, domain, from, subject, since, limit: String(size), cursor });
  return { method: "GET", path: "/v1/messages", params };
}

export function getMessageRequest(id: string, headers: boolean): ApiRequest {
  const params: Record<string, string> = headers ? { include: "headers" } : {};
  return { method: "GET", path: `/v1/messages/${segment(id, "messageId")}`, params };
}

export function rawRequest(id: string): ApiRequest {
  return { method: "GET", path: `/v1/messages/${segment(id, "messageId")}/raw` };
}

export function attachmentRequest(id: string, attachmentId: string): ApiRequest {
  const path = `/v1/messages/${segment(id, "messageId")}/attachments/${segment(attachmentId, "attachmentId")}`;
  return { method: "GET", path };
}

export function deleteMessageRequest(id: string): ApiRequest {
  return { method: "DELETE", path: `/v1/messages/${segment(id, "messageId")}` };
}

export function deleteAllRequest(to: string): ApiRequest {
  return { method: "DELETE", path: "/v1/messages", params: { to: required(to, "to") } };
}

export function claimRequest(local: string, domain: string): ApiRequest {
  const body = JSON.stringify({ local: required(local, "local"), domain: required(domain, "domain") });
  return { method: "POST", path: "/v1/addresses", body };
}

export const listAddressesRequest: ApiRequest = { method: "GET", path: "/v1/addresses" };

export function releaseRequest(address: string): ApiRequest {
  return { method: "DELETE", path: `/v1/addresses/${segment(address, "address")}` };
}

export const listWebhooksRequest: ApiRequest = { method: "GET", path: "/v1/webhooks" };

export function createWebhookRequest(url: string, filterTo: string | null | undefined): ApiRequest {
  if (typeof (filterTo ?? "") !== "string") throw new TypeError("filterTo must be a string");
  return {
    method: "POST",
    path: "/v1/webhooks",
    body: JSON.stringify({ url: required(url, "url"), filter_to: filterTo ?? null }),
    resend: false,
    note: "The webhook may have been created: check webhooks.list() before creating it again.",
  };
}

export function deleteWebhookRequest(id: string): ApiRequest {
  return { method: "DELETE", path: `/v1/webhooks/${segment(id, "webhookId")}` };
}

export function enableWebhookRequest(id: string): ApiRequest {
  return { method: "POST", path: `/v1/webhooks/${segment(id, "webhookId")}/enable` };
}

/** Sent again, it returns the test delivery that is still pending or, at worst, queues one more test event. */
export function testWebhookRequest(id: string): ApiRequest {
  return { method: "POST", path: `/v1/webhooks/${segment(id, "webhookId")}/test` };
}

export function deliveriesRequest(id: string, size: number, cursor: string | null): ApiRequest {
  const params = query({ limit: String(size), cursor });
  return { method: "GET", path: `/v1/webhooks/${segment(id, "webhookId")}/deliveries`, params };
}

/** Never sent again: a second one can make a second real attempt at the receiving server. */
export function retryDeliveryRequest(id: string, deliveryId: string): ApiRequest {
  const delivery = `deliveries/${segment(deliveryId, "deliveryId")}`;
  return {
    method: "POST",
    path: `/v1/webhooks/${segment(id, "webhookId")}/${delivery}/retry`,
    resend: false,
    note: "The delivery may have been retried: check webhooks.deliveries() before retrying it again.",
  };
}

/** UTC with milliseconds, as the API compares it. */
export function formatSince(since: Date | null | undefined): string | undefined {
  if (since === undefined || since === null) return undefined;
  if (!types.isDate(since) || Number.isNaN(since.getTime()))
    throw new TypeError("since must be a valid Date");
  return since.toISOString();
}

export function checkLimit(limit: number | null | undefined): void {
  if (limit !== undefined && limit !== null && !(Number.isInteger(limit) && limit >= 1)) {
    throw new TypeError("limit must be a whole number of at least 1");
  }
}

export function pageSize(limit: number | null | undefined, returned: number): number {
  return Math.min(MAX_PAGE_SIZE, (limit ?? Number.POSITIVE_INFINITY) - returned);
}

// ---------------------------------------------------------------- wait

/** The since value of a wait: from `since`, or 1 ms after the message `after`, or undefined. */
export function waitSince(
  after: Message | null | undefined,
  since: Date | null | undefined,
): string | undefined {
  if (after === undefined || after === null) return formatSince(since);
  if (since !== undefined && since !== null) throw new TypeError("pass after or since, not both");
  const received = after.receivedAt;
  if (!types.isDate(received) || Number.isNaN(received.getTime())) {
    throw new TypeError("after must be a Message, with a Date in receivedAt");
  }
  return formatSince(new Date(received.getTime() + 1));
}

export function checkTimeout(timeout: number): void {
  if (typeof timeout !== "number" || !(timeout > 0) || timeout === Number.POSITIVE_INFINITY) {
    throw new TypeError("timeout must be a positive number of milliseconds");
  }
}

export function waitRequest(
  to: string,
  since: string | undefined,
  seconds: number,
  from: string | null | undefined,
  subject: string | null | undefined,
): ApiRequest {
  const params = query({ to: required(to, "to"), since, timeout: String(seconds), from, subject });
  return { method: "GET", path: "/v1/wait", params };
}

/** Seconds to ask for in the next wait request (whole, rounded up, at most 60); 0 when less than 1 ms is left. */
export function waitSeconds(left: number): number {
  return left < 1 ? 0 : Math.min(MAX_WAIT_PER_REQUEST, Math.ceil(left / 1000));
}

/** Milliseconds before the next wait request after `error`, never more than `left`; null: throw `error`. */
export function waitRetryDelay(error: MailFetchError, left: number): number | null {
  let delay = WAIT_RETRY_DELAY;
  if (error instanceof APIError) {
    if (!(error instanceof RateLimitError || (error.status >= 500 && error.retryable))) return null;
    delay = error.retryAfterMs ?? WAIT_RETRY_DELAY;
  }
  return Math.max(0, Math.min(delay, left));
}

export function waitTimeoutError(to: string, timeout: number, last: MailFetchError | null): WaitTimeoutError {
  const text = `No email to ${to} within ${timeout / 1000} seconds`;
  if (!last) return new WaitTimeoutError(text, to, timeout);
  return new WaitTimeoutError(`${text}; last error: ${last.message}`, to, timeout, { cause: last });
}

// ---------------------------------------------------------------- stream

export function streamRequest(
  to: string | undefined,
  tag: string | undefined,
  lastEventId: string | null,
): ApiRequest {
  const headers: Record<string, string> = { Accept: "text/event-stream" };
  if (lastEventId !== null) headers["Last-Event-ID"] = lastEventId;
  return { method: "GET", path: "/v1/stream", params: query({ to, tag }), headers };
}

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
  const requestId =
    typeof data?.request_id === "string" ? data.request_id : String(headers["x-request-id"] ?? "") || null;
  const ErrorClass = ERROR_CLASSES[status] ?? APIError;
  if (typeof detail?.code === "string") {
    const message = String(detail.message ?? "");
    const retryAfterMs = secondsToMs(detail.retry_after);
    return new ErrorClass(status, detail.code, message, Boolean(detail.retryable), requestId, retryAfterMs);
  }
  const message = `HTTP ${status} without a MailFetch error body`;
  const retryable = status === 429 || status >= 500;
  const retryAfterMs = secondsToMs(headers["retry-after"]);
  return new ErrorClass(status, `http_${status}`, message, retryable, requestId, retryAfterMs);
}

/** The API says seconds. null and "" are unknown, not 0. */
function secondsToMs(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : null;
}

/** Milliseconds to sleep before sending `request` again after `attempt` failed with `error`, or null. */
export function retryDelay(request: ApiRequest, attempt: number, error: MailFetchError): number | null {
  if (attempt >= MAX_ATTEMPTS) return null;
  if (error instanceof RateLimitError) {
    const delay = error.retryAfterMs ?? DEFAULT_RETRY_AFTER;
    return delay <= MAX_RETRY_AFTER ? delay : null;
  }
  if (request.resend === false) return null;
  const cut = error instanceof MailFetchConnectionError;
  const serverError = error instanceof APIError && error.status >= 500 && error.retryable;
  return cut || serverError ? (BACKOFF[attempt - 1] ?? null) : null;
}

/** The connection error for a request, with the secrets masked. */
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
