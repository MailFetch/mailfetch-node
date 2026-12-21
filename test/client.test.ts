import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { inspect } from "node:util";
import { Pool, sleep } from "../src/http.ts";
import * as sdk from "../src/index.ts";
import { FakeApi, pause, until } from "./fake-api.ts";
import { errorJson, itemJson, meJson, runProgram, sendTo, setup, TEST_KEY } from "./helpers.ts";

const DOMAINS = { json: { domains: ["pluh.app"] } };
const CLOSED = { name: "MailFetchError", message: "the client is closed" };

/** Rejects with a connection error that has no cause and does not show the key. */
async function connectionFails(call: Promise<unknown>, text: RegExp): Promise<void> {
  await assert.rejects(call, (error: Error) => {
    assert.ok(error instanceof sdk.MailFetchConnectionError, inspect(error));
    assert.match(error.message, text);
    assert.equal(error.cause, undefined);
    assert.ok(!inspect(error).includes(TEST_KEY));
    return true;
  });
}

test("the key comes from the environment", async (t) => {
  const { api } = await setup(t);
  assert.throws(() => new sdk.MailFetch(), /MAILFETCH_KEY/);
  process.env.MAILFETCH_KEY = TEST_KEY;
  t.after(() => delete process.env.MAILFETCH_KEY);
  api.answer(DOMAINS);
  const mf = new sdk.MailFetch({ baseUrl: api.url });
  t.after(() => mf.close());
  assert.deepEqual(await mf.domains(), ["pluh.app"]);
  assert.equal(api.requests[0]?.headers.authorization, `Bearer ${TEST_KEY}`);
});

test("me and the headers", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ json: meJson() });
  assert.equal((await mf.me()).accountCode, "kd34");
  const [sent] = api.requests;
  assert.deepEqual([sent?.method, sent?.target], ["GET", "/v1/me"]);
  assert.equal(sent?.headers["user-agent"], `mailfetch-node/${sdk.VERSION}`);
  assert.equal(sent?.headers.authorization, `Bearer ${TEST_KEY}`);
  assert.equal(sent?.headers.accept, "application/json");
});

test("a redirect is not followed", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ status: 302, headers: { Location: `${api.url}/elsewhere` } });
  await assert.rejects(mf.domains(), { name: "APIError", status: 302, code: "http_302" });
  assert.equal(api.requests.length, 1);
});

test("the key is in no output", async (t) => {
  const { api, mf } = await setup(t);
  assert.equal(inspect(mf), `MailFetch(baseUrl="${api.url}")`);
  assert.ok(!inspect(mf, { showHidden: true, depth: 9, customInspect: false }).includes(TEST_KEY));
  assert.ok(!JSON.stringify(mf).includes(TEST_KEY));
  api.answer({ status: 401, json: errorJson("unauthorized") });
  await assert.rejects(mf.me(), (error: Error) => {
    assert.ok(error instanceof sdk.AuthenticationError);
    return !inspect(error).includes(TEST_KEY) && !JSON.stringify(error).includes(TEST_KEY);
  });
});

test("retried after a 503 and a cut", async (t) => {
  const { api, mf, sleeps } = await setup(t);
  api.answer({ status: 503, body: "deploying" }, { cut: true }, DOMAINS);
  assert.deepEqual(await mf.domains(), ["pluh.app"]);
  assert.deepEqual(sleeps, [500, 1000]);
});

test("three cuts are an error, and node:http adds no attempts of its own", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ cut: true }, { cut: true }, { cut: true });
  await connectionFails(mf.domains(), /^GET \/v1\/domains: /);
  assert.equal(api.requests.length, 3);
});

test("not HTTP, or a body that ends early, is a connection error", async (t) => {
  const { api, mf } = await setup(t);
  const short = "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{";
  api.answer({ raw: "this is not HTTP\r\n\r\n" }, { raw: short }, { raw: short });
  await connectionFails(mf.domains(), /^GET \/v1\/domains: /);
});

test("an unreachable server", async (t) => {
  const { api, mf, sleeps } = await setup(t);
  await api.stop();
  await connectionFails(mf.me(), /ECONNREFUSED/);
  assert.deepEqual(sleeps, [500, 1000]);
  await api.start(); // for the clean-up
});

test("a 429 waits retry_after; more than 60 s reaches the caller", async (t) => {
  const { api, mf, sleeps } = await setup(t);
  api.answer({ status: 429, json: errorJson("rate_limited", true, 2) }, DOMAINS);
  await mf.domains();
  assert.deepEqual(sleeps, [2000]);
  api.answer({ status: 429, json: errorJson("rate_limited", true, 61) });
  await assert.rejects(mf.domains(), { name: "RateLimitError", retryAfterMs: 61_000 });
  assert.deepEqual(sleeps, [2000]);
});

test("a DELETE sent again after a 503 and then 404 is done, but not after a 429", async (t) => {
  const { api, mf } = await setup(t);
  const request = { method: "DELETE", path: "/v1/messages/msg_1" } as const;
  const notFound = { status: 404, json: errorJson("not_found") };
  const { signal } = new AbortController();
  api.answer({ status: 503 }, notFound);
  await mf._call(request, signal);
  api.answer({ status: 429, json: errorJson("rate_limited", true, 1) }, notFound);
  await assert.rejects(mf._call(request, signal), sdk.NotFoundError);
  api.answer(notFound);
  await assert.rejects(mf._call(request, signal), sdk.NotFoundError);
});

test("the read timeout is silence, not the total", async (t) => {
  const { api } = await setup(t);
  const { signal } = new AbortController();
  const request = { method: "GET", path: "/v1/domains" } as const;
  api.answer({ slow: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"] }); // 600 ms in total, 60 ms between chunks
  const response = await sendTo(api.url, request, 400, signal);
  assert.equal(Buffer.from(response.body).toString(), "abcdefghij");
  api.answer({ delay: 250, stall: 250, body: "late" }); // 500 ms before the first byte of the body
  assert.equal((await sendTo(api.url, request, 400, signal)).status, 200);
  api.answer({ stall: 400, body: "too late" });
  await connectionFails(sendTo(api.url, request, 100, signal), /no answer for 0.1 seconds/);
  api.answer({ delay: 400, ...DOMAINS });
  await connectionFails(sendTo(api.url, request, 50, signal), /no answer for 0.05 seconds/);
});

test("close() ends a running request at once", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ delay: 2000, ...DOMAINS });
  const call = mf.domains();
  const rejected = assert.rejects(call, CLOSED);
  await until(() => api.requests.length === 1);
  const started = performance.now();
  await mf.close();
  await rejected;
  assert.ok(performance.now() - started < 200);
  await until(() => api.disconnects === 1);
  assert.equal(api.requests.length, 1);
});

test("close() ends a retry sleep at once", async (t) => {
  const { api, mf } = await setup(t);
  mf._sleep = sleep;
  api.answer({ status: 429, json: errorJson("rate_limited", true, 30) });
  const rejected = assert.rejects(mf.domains(), CLOSED);
  await pause(80);
  const started = performance.now();
  await mf.close();
  await rejected;
  assert.ok(performance.now() - started < 200);
});

test("a closed client", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ json: meJson() });
  await mf.newAddress(); // caches the account
  await mf.close();
  await mf.close(); // twice is fine
  for (const call of [() => mf.me(), () => mf.domains(), () => mf.newAddress()]) {
    await assert.rejects(call(), CLOSED);
  }
  assert.equal(api.requests.length, 1);
});

test("newAddress asks for the account once, also in parallel", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ json: meJson(), delay: 30 });
  const addresses = await Promise.all(["signup", "reset", "reset"].map((tag) => mf.newAddress(tag)));
  assert.equal(new Set(addresses).size, 3);
  assert.match(addresses[0] ?? "", /^signup-[a-z0-9]{8}\.kd34@pluh\.app$/);
  assert.match(await mf.newAddress(undefined, { domain: "pluh.app" }), /^test-/);
  await assert.rejects(mf.newAddress("a", { domain: "unknown.invalid" }), TypeError);
  assert.equal(api.requests.length, 1);
});

test("newAddress: a failed account request is not cached", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ status: 401, json: errorJson("unauthorized") }, { json: meJson() });
  await assert.rejects(mf.newAddress(), sdk.AuthenticationError);
  assert.match(await mf.newAddress(), /\.kd34@pluh\.app$/);
});

test("newAddress: an invalid tag sends nothing", async (t) => {
  const { api, mf } = await setup(t);
  await assert.rejects(mf.newAddress("SignUp"), TypeError);
  await assert.rejects(mf.newAddress(""), /tag must not be empty/);
  assert.equal(api.requests.length, 0);
});

test("no listener stays on a signal, whatever happens", async (t) => {
  const { api } = await setup(t);
  const stop = new AbortController();
  const { signal } = stop;
  const request = { method: "GET", path: "/v1/domains" } as const;
  const listeners = () => getEventListeners(signal, "abort").length;
  api.answer(DOMAINS, { cut: true }, { delay: 200 });
  await sendTo(api.url, request, 1000, signal);
  assert.equal(listeners(), 0);
  await connectionFails(sendTo(api.url, request, 1000, signal), /GET/);
  assert.equal(listeners(), 0);
  await sleep(1, signal);
  assert.equal(listeners(), 0);
  const running = [sendTo(api.url, request, 1000, signal), sleep(60_000, signal)];
  assert.equal(listeners(), 2);
  stop.abort(new Error("stop"));
  for (const promise of running) await assert.rejects(promise, /stop/);
  assert.equal(listeners(), 0);
  await assert.rejects(sleep(1, signal), /stop/);
});

test("the process ends by itself after an aborted sleep and an answered request", async (t) => {
  const { api } = await setup(t);
  api.answer(DOMAINS);
  await runProgram(`
    import { sleep } from "./src/http.ts";
    import { MailFetch } from "./src/index.ts";
    const stop = new AbortController();
    const long = sleep(60_000, stop.signal);
    stop.abort();
    await long.catch(() => {});
    await new MailFetch({ apiKey: "k", baseUrl: "${api.url}" }).domains(); // not closed`);
});

test("two servers, two clients: closing one leaves the other alone", async (t) => {
  const { mf } = await setup(t);
  const other = await new FakeApi().start();
  t.after(() => other.stop());
  const second = new sdk.MailFetch({ apiKey: TEST_KEY, baseUrl: other.url });
  t.after(() => second.close());
  other.answer({ delay: 50, ...DOMAINS });
  const call = second.domains();
  await mf.close();
  assert.deepEqual(await call, ["pluh.app"]);
});

test("unknown or misplaced options are refused", async (t) => {
  const { api, mf } = await setup(t);
  const Client = sdk.MailFetch as unknown as new (options: unknown) => sdk.MailFetch;
  assert.throws(() => new Client({ api_key: TEST_KEY }), /unknown option "api_key"; known: apiKey, baseUrl/);
  assert.throws(
    () => new Client(TEST_KEY),
    (error: Error) => error instanceof TypeError && !error.message.includes(TEST_KEY),
  );
  for (const wrong of ["pluh.app", Promise.resolve({}), new Map(), new Date(), [], null]) {
    await assert.rejects(mf.newAddress("a", wrong as object), /options must be an object/);
  }
  assert.equal(api.requests.length, 0);
});

test("fake timers of the test do not stop our own", async (t) => {
  const { api, mf } = await setup(t);
  mf._sleep = sleep;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  api.answer({ status: 503 }, DOMAINS);
  assert.deepEqual(await mf.domains(), ["pluh.app"]); // sleeps 500 ms for real
  api.answer({ delay: 100_000 });
  await connectionFails(
    sendTo(api.url, { method: "GET", path: "/v1/me" }, 50, new AbortController().signal),
    /no answer/,
  );
});

test("close() does not hide the error of a test that no longer awaits a call", async (t) => {
  const { api } = await setup(t);
  api.answer({ delay: 1000, ...DOMAINS });
  const program = `
    import { MailFetch } from "./src/index.ts";
    const mf = new MailFetch({ apiKey: "k", baseUrl: "${api.url}" });
    const call = mf.domains();
    setTimeout(async () => {
      await mf.close();
      setTimeout(() => call.catch((error) => console.log("still rejects:", error.message)), 20);
    }, 50);`;

  assert.equal((await runProgram(program)).trim(), "still rejects: the client is closed");
});

test("close() marks the promise of a list that nobody awaits", async (t) => {
  const { api } = await setup(t);
  api.answer({ delay: 1000, json: { messages: [itemJson()], next_cursor: null } });
  await runProgram(`
    import { MailFetch } from "./src/index.ts";
    const mf = new MailFetch({ apiKey: "k", baseUrl: "${api.url}" });
    mf.messages.list().next();
    setTimeout(() => mf.close(), 50);`);
});

test("short requests share a connection; a wait and a retry after a cut open a new one", async (t) => {
  const { api, mf } = await setup(t);
  const limited = { status: 429, json: errorJson("rate_limited", true, 0) };
  api.answer(DOMAINS, limited, DOMAINS, { cut: true }, DOMAINS);
  for (let i = 0; i < 3; i++) await mf.domains(); // the second is retried after a 429, the third after a cut
  api.answer({ status: 401, json: errorJson("unauthorized") });
  await assert.rejects(mf.wait("a.kd34@pluh.app"), sdk.AuthenticationError);
  const used = api.requests.map((request) => request.headers.connection);
  assert.deepEqual(used, ["keep-alive", "keep-alive", "keep-alive", "keep-alive", "close", "close"]);
  const ports = api.requests.map((request) => request.port);
  assert.equal(new Set(ports.slice(0, 4)).size, 1);
  assert.equal(new Set(ports).size, 3);
});

test("a kept connection that died without a sign: the retry gets through", async (t) => {
  const { api } = await setup(t);
  const pool = new Pool();
  t.after(() => pool.destroy());
  const { signal } = new AbortController();
  const request = { method: "GET", path: "/v1/domains" } as const;
  api.answer(DOMAINS, { delay: 60_000 }, DOMAINS);
  await sendTo(api.url, request, 1000, signal, pool);
  await connectionFails(sendTo(api.url, request, 200, signal, pool), /no answer for 0.2 seconds/);
  assert.equal(api.requests[1]?.port, api.requests[0]?.port);
  assert.equal((await sendTo(api.url, request, 1000, signal, null)).status, 200);
});

test("close() closes the kept connections", async (t) => {
  const { api, mf } = await setup(t);
  api.answer(DOMAINS);
  await mf.domains();
  assert.equal(await api.connections(), 1);
  await mf.close();
  await until(async () => (await api.connections()) === 0);
});

test("the client can be disposed of", async (t) => {
  const { mf } = await setup(t);
  await mf[Symbol.asyncDispose]();
  await assert.rejects(mf.me(), CLOSED);
});
