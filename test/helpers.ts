import { execFile } from "node:child_process";
import type { TestContext } from "node:test";
import type { ApiRequest, ApiResponse } from "../src/core.ts";
import { type Pool, send } from "../src/http.ts";
import { MailFetch } from "../src/index.ts";
import { FakeApi } from "./fake-api.ts";

export const TEST_KEY = "mf_live_TESTKEY0123456789abcdef";

// No key or proxy of the machine that runs the tests.
for (const name of ["MAILFETCH_KEY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
  delete process.env[name];
  delete process.env[name.toLowerCase()];
}

/** Send once with the test key; by default over a new connection. */
export function sendTo(
  baseUrl: string,
  request: ApiRequest,
  readTimeout: number,
  signal: AbortSignal,
  pool: Pool | null = null,
): Promise<ApiResponse> {
  return send({ baseUrl, apiKey: TEST_KEY }, pool, request, readTimeout, signal);
}

/** A fake API and a client for it; `sleeps` records the retry sleeps, which take no time. */
export async function setup(t: TestContext): Promise<{ api: FakeApi; mf: MailFetch; sleeps: number[] }> {
  const api = await new FakeApi().start();
  const mf = new MailFetch({ apiKey: TEST_KEY, baseUrl: api.url });
  const sleeps: number[] = [];
  mf._sleep = async (ms) => {
    sleeps.push(ms);
  };
  t.after(async () => {
    await mf.close();
    await api.stop();
  });
  return { api, mf, sleeps };
}

export function meJson(changes: object = {}): object {
  return {
    plan: "free",
    account_code: "kd34",
    domains: ["pluh.app"],
    limits: { emails_per_day: 100, rate_limit_per_second: 5 },
    usage: { emails_this_month: 112, emails_today: 9, month_resets_at: "2026-12-01T00:00:00Z" },
    ...changes,
  };
}

export function errorJson(code: string, retryable = false, retryAfter: number | null = null): object {
  return {
    error: { code, message: `${code} happened`, retryable, retry_after: retryAfter },
    request_id: "req_TEST",
  };
}

/** A full message as the API returns it. */
export function messageJson(changes: object = {}): Record<string, unknown> {
  return {
    id: "msg_01JDX4K7Q2M8V3N5P9R1T6W0YZ",
    to: "signup-x7k2m9qa.kd34@pluh.app",
    routing: "tag",
    tag: "signup-x7k2m9qa",
    domain: "pluh.app",
    from: { address: "no-reply@pluh.app", name: "Example App" },
    envelope_from: "bounce@pluh.app",
    subject: "Your verification code",
    received_at: "2026-11-28T14:03:11.123Z",
    expires_at: "2026-12-01T14:03:11.123Z",
    codes: [{ value: "482913", source: "text", confidence: "high" }],
    links: [
      { url: "https://pluh.app/verify?token=abc123", text: "Verify email", kind: "verify", source: "html" },
    ],
    attachments: [{ id: "att_1", filename: "invoice.pdf", content_type: "application/pdf", size: 48211 }],
    size: 18234,
    parse_failed: false,
    text: "Your code is 482913.",
    html: "<p>Your code is <b>482913</b></p>",
    ...changes,
  };
}

/** A message as listed: without text and html. */
export function itemJson(changes: object = {}): Record<string, unknown> {
  const { text: _text, html: _html, ...item } = messageJson(changes);
  return item;
}

export function addressJson(): object {
  return {
    id: "adr_1",
    address: "john@pluh.app",
    local: "john",
    domain: "pluh.app",
    created_at: "2026-11-28T10:15:00Z",
  };
}

export function webhookJson(changes: object = {}): object {
  return {
    id: "whk_1",
    url: "https://example.com/mailfetch-hook",
    filter_to: "signup",
    active: true,
    consecutive_failures: 0,
    failing_since: null,
    created_at: "2026-11-28T10:15:00Z",
    ...changes,
  };
}

export function deliveryJson(changes: object = {}): object {
  return {
    id: "dlv_1",
    webhook_id: "whk_1",
    event: "message.received",
    test: true,
    message_id: null,
    status: "pending",
    attempt: 0,
    status_code: null,
    error: null,
    next_attempt_at: "2026-11-28T10:16:00Z",
    delivered_at: null,
    created_at: "2026-11-28T10:15:00Z",
    ...changes,
  };
}

/** The output of a program in its own process; it must end within 15 s. */
export function runProgram(code: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ["--input-type=module", "-e", code],
      { timeout: 15_000, env },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}
