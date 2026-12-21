import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ApiRequest,
  buildUrl,
  checkBaseUrl,
  checkTag,
  connectionError,
  errorFromResponse,
  makeAddress,
  meRequest,
  resolveApiKey,
  retryDelay,
} from "../src/core.ts";
import * as sdk from "../src/index.ts";
import { meFromJson, parseBody, parseTime } from "../src/models.ts";
import { meJson, TEST_KEY } from "./helpers.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

function respond(status: number, body: string, headers: Record<string, string> = {}) {
  return errorFromResponse({ status, headers: new Headers(headers), body: Buffer.from(body) });
}

function apiError(status: number, retryable = false, retryAfter: number | null = null): sdk.APIError {
  const detail = { code: "some_code", message: "m", retryable, retry_after: retryAfter };
  const error = respond(status, JSON.stringify({ error: detail, request_id: "req_1" }));
  assert.ok(error);
  return error;
}

test("valid tags", () => {
  for (const tag of ["test", "a", "sign_up", "a.b.c", "x".repeat(31), "0-9", "-x"]) checkTag(tag);
});

test("invalid tags", () => {
  for (const tag of ["x".repeat(32), "Signup", "a..b", ".a", "sign up", "ü", "a@b", "a+b", "a\n"]) {
    assert.throws(() => checkTag(tag), TypeError, tag);
  }
  assert.throws(() => checkTag(""), /tag must not be empty/);
  assert.throws(() => checkTag(5 as unknown as string), /must be a string/);
});

test("the shape of a new address", () => {
  const me = meFromJson(meJson());
  assert.match(makeAddress("signup", me, undefined), /^signup-[a-z0-9]{8}\.kd34@pluh\.app$/);
  assert.notEqual(makeAddress("signup", me, undefined), makeAddress("signup", me, undefined));
  assert.throws(() => makeAddress("signup", me, "other.invalid"), /not one of your mail domains/);
  const none = meFromJson(meJson({ domains: [] }));
  assert.throws(() => makeAddress("signup", none, undefined), /no mail domains/);
});

test("the query is encoded", () => {
  const params = { to: "a+b@pluh.app", from: "Jane Doe", subject: "ü" };
  const url = buildUrl("https://api.test", { method: "GET", path: "/v1/messages", params });
  assert.equal(url, "https://api.test/v1/messages?to=a%2Bb%40pluh.app&from=Jane%20Doe&subject=%C3%BC");
});

test("me is parsed, the keys of limits stay as they are", () => {
  const me = meFromJson(meJson({ limits: { emails_per_day: 100, something_new: 7 }, new_field: 1 }));
  assert.deepEqual(me, {
    plan: "free",
    accountCode: "kd34",
    domains: ["pluh.app"],
    limits: { emails_per_day: 100, something_new: 7 },
    usage: { emailsThisMonth: 112, emailsToday: 9, monthResetsAt: new Date("2026-12-01T00:00:00Z") },
  });
});

test("times without an offset are UTC", () => {
  assert.equal(parseTime("2026-11-28T14:03:11.123").toISOString(), "2026-11-28T14:03:11.123Z");
  assert.equal(parseTime("2026-11-28T14:03:11+02:00").toISOString(), "2026-11-28T12:03:11.000Z");
  for (const bad of ["yesterday", "garbage 1", "5", 7, null, "2026-13-01T00:00:00Z"]) {
    assert.throws(() => parseTime(bad as string), /not a time/, String(bad));
  }
});

test("an unexpected body is a MailFetchError that does not quote it", () => {
  for (const body of ["<html>secret", "{}", "[]", "null", '{"plan": "free"}']) {
    assert.throws(
      () => parseBody(bytes(body), meFromJson),
      (error: Error) => error instanceof sdk.MailFetchError && /^Unexpected response/.test(error.message),
      body,
    );
  }
  const noLimits = JSON.stringify(meJson({ limits: null }));
  assert.throws(() => parseBody(bytes(noLimits), meFromJson), /limits is not an object/);
  assert.throws(
    () => parseBody(bytes("<html>secret"), meFromJson),
    (error: Error) => !/secret/.test(error.message),
  );
});

test("error classes by status", () => {
  const classes = {
    401: sdk.AuthenticationError,
    402: sdk.LimitReachedError,
    403: sdk.PermissionDeniedError,
    404: sdk.NotFoundError,
    405: sdk.APIError,
    409: sdk.ConflictError,
    422: sdk.ValidationError,
    429: sdk.RateLimitError,
    500: sdk.APIError,
  };
  for (const [status, ErrorClass] of Object.entries(classes)) {
    const error = apiError(Number(status));
    assert.equal(error.constructor, ErrorClass);
    assert.equal(error.name, ErrorClass.name);
    assert.ok(error instanceof sdk.MailFetchError);
    assert.equal(error.message, `${status} some_code: m (request_id req_1)`);
    assert.deepEqual([error.apiMessage, error.requestId, error.retryAfterMs], ["m", "req_1", null]);
  }
  assert.equal(respond(204, ""), null);
});

test("a 502 without our JSON is an APIError", () => {
  const error = respond(502, "<html>Bad Gateway</html>", { "X-Request-Id": "req_x" });
  assert.equal(error?.constructor, sdk.APIError);
  assert.deepEqual([error?.code, error?.retryable, error?.requestId], ["http_502", true, "req_x"]);
  for (const body of ["null", "[]", '{"error": "text"}', '{"error": null}']) {
    assert.equal(respond(500, body)?.code, "http_500", body);
  }
});

test("retry_after becomes milliseconds; null and empty are unknown, not 0", () => {
  assert.equal(apiError(429, true, 2).retryAfterMs, 2000);
  assert.equal(apiError(429, true, 0.1).retryAfterMs, 100);
  assert.equal(apiError(429, true, 0).retryAfterMs, 0);
  assert.equal(apiError(429, true, null).retryAfterMs, null);
  assert.equal(respond(429, "", { "Retry-After": "7" })?.retryAfterMs, 7000);
  assert.equal(respond(429, "", { "Retry-After": "" })?.retryAfterMs, null);
  assert.equal(respond(429, "", { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" })?.retryAfterMs, null);
});

test("the retry decision", () => {
  const get = meRequest;
  const once: ApiRequest = { method: "POST", path: "/v1/webhooks", body: "{}", resend: false };
  const cut = new sdk.MailFetchConnectionError("cut");
  const cases: [ApiRequest, number, sdk.MailFetchError, number | null][] = [
    [get, 1, cut, 500],
    [get, 2, cut, 1000],
    [get, 3, cut, null],
    [get, 1, apiError(503, true), 500],
    [once, 1, cut, null],
    [once, 1, apiError(500, true), null],
    [once, 1, apiError(429, true, 2), 2000],
    [get, 1, apiError(429, true), 1000],
    [get, 1, apiError(429, true, 60), 60_000],
    [get, 1, apiError(429, true, 61), null],
    [get, 1, apiError(500), null],
    [get, 1, apiError(404), null],
    [get, 1, apiError(401), null],
  ];
  for (const [request, attempt, error, expected] of cases) {
    assert.equal(retryDelay(request, attempt, error), expected, `${error.message}, attempt ${attempt}`);
  }
});

test("the API key", () => {
  assert.equal(resolveApiKey(undefined, ` ${TEST_KEY}\n`), TEST_KEY);
  assert.throws(() => resolveApiKey(undefined, undefined), /No API key.*MAILFETCH_KEY/);
  assert.throws(() => resolveApiKey("", TEST_KEY), /No API key/); // an empty option does not fall back
  assert.throws(
    () => resolveApiKey("mf_live_a\nb", undefined),
    (error: Error) => error instanceof sdk.MailFetchError && !error.message.includes("mf_live_a"),
  );
});

test("baseUrl", () => {
  assert.equal(checkBaseUrl("https://api.mailfetch.dev/"), "https://api.mailfetch.dev");
  for (const url of [
    "api.mailfetch.dev",
    "ftp://pluh.app",
    "https://pluh.app?x=1",
    "https://pluh.app#x",
    "https://",
    "https://pluh.app ",
  ]) {
    assert.throws(() => checkBaseUrl(url), /baseUrl must be/, url);
  }
  assert.throws(
    () => checkBaseUrl("https://user:hunter2@pluh.app"),
    (error: Error) => error instanceof TypeError && !error.message.includes("hunter2"),
  );
});

test("a connection error is masked and has the note", () => {
  const error = connectionError({ ...meRequest, note: "Look first." }, `boom ${TEST_KEY}`, [TEST_KEY]);
  assert.equal(error.message, "GET /v1/me: boom ***. Look first.");
});
