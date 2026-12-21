import type { TestContext } from "node:test";
import { MailFetch } from "../src/index.ts";
import { FakeApi } from "./fake-api.ts";

export const TEST_KEY = "mf_live_TESTKEY0123456789abcdef";

// No key or proxy of the machine that runs the tests.
for (const name of ["MAILFETCH_KEY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
  delete process.env[name];
  delete process.env[name.toLowerCase()];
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
