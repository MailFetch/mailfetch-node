import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { type TestContext, test } from "node:test";
import { waitRetryDelay, waitSeconds, waitSince } from "../src/core.ts";
import { sleep } from "../src/http.ts";
import * as sdk from "../src/index.ts";
import { messageFromJson } from "../src/models.ts";
import { pause, until } from "./fake-api.ts";
import { errorJson, messageJson, runProgram, setup } from "./helpers.ts";

const TO = "signup-x7k2m9qa.kd34@pluh.app";
const SINCE = new Date("2026-11-28T14:00:00Z");

/** A client whose clock stands still: only its sleeps and `clock.now += ...` move it. */
async function setupClock(t: TestContext) {
  const { api, mf, sleeps } = await setup(t);
  const clock = { now: 1_000_000 };
  mf._now = () => clock.now;
  mf._sleep = async (ms) => {
    sleeps.push(ms);
    clock.now += ms;
  };
  return { api, mf, sleeps, clock };
}

test("the seconds of the next request", () => {
  const cases = [150_000, 60_000, 59_200, 30_000, 300, 0.9, 0, -5].map(waitSeconds);
  assert.deepEqual(cases, [60, 60, 60, 30, 1, 0, 0, 0]);
});

test("the delay after an error never passes the deadline", () => {
  const error = (status: number, retryable: boolean, retryAfterMs: number | null = null) =>
    status === 429
      ? new sdk.RateLimitError(status, "x", "m", retryable, null, retryAfterMs)
      : new sdk.APIError(status, "x", "m", retryable, null, retryAfterMs);
  assert.equal(waitRetryDelay(error(429, true, 5000), 1500), 1500);
  assert.equal(waitRetryDelay(error(429, true), 9000), 1000);
  assert.equal(waitRetryDelay(new sdk.MailFetchConnectionError("cut"), 9000), 1000);
  assert.equal(waitRetryDelay(error(502, true), 200), 200);
  assert.equal(waitRetryDelay(error(500, true, 3000), 9000), 3000);
  assert.equal(waitRetryDelay(error(500, true), -1), 0);
  assert.equal(waitRetryDelay(error(500, false), 9000), null);
  assert.equal(waitRetryDelay(error(422, false), 9000), null);
});

test("after is one millisecond later", () => {
  const first = messageFromJson(messageJson());
  assert.equal(waitSince(first, undefined), "2026-11-28T14:03:11.124Z");
  assert.equal(waitSince(undefined, undefined), undefined);
  assert.throws(() => waitSince(first, new Date()), /not both/);
  assert.throws(() => waitSince(JSON.parse(JSON.stringify(first)), undefined), /after must be a Message/);
  assert.throws(() => waitSince(undefined, new Date("no")), /since must be a valid Date/);
  assert.throws(() => waitSince(undefined, "2026-11-28" as unknown as Date), /since must be a valid Date/);
});

test("a message at once, without since", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ json: messageJson() });
  const message = await mf.wait(TO);
  assert.equal(message.code, "482913");
  assert.equal(message.text, "Your code is 482913.");
  assert.deepEqual([api.requests[0]?.path, api.requests[0]?.params], ["/v1/wait", { to: TO, timeout: "30" }]);
});

test("204, a cut and 5xx: asked again with the same since", async (t) => {
  const { api, mf, sleeps } = await setupClock(t);
  const internal = { status: 500, json: errorJson("internal_error", true) };
  api.answer({ status: 204 }, { cut: true }, { status: 502, body: "<html>" }, internal, {
    json: messageJson(),
  });
  await mf.wait(TO, { since: SINCE, timeout: 60_000, from: "Example", subject: "code" });
  const params = api.requests.map((request) => request.params);
  assert.equal(params.length, 5);
  for (const { timeout: _, ...rest } of params) {
    assert.deepEqual(rest, { to: TO, since: "2026-11-28T14:00:00.000Z", from: "Example", subject: "code" });
  }
  assert.deepEqual(
    params.map((p) => p.timeout),
    ["60", "60", "59", "58", "57"],
  );
  assert.deepEqual(sleeps, [1000, 1000, 1000]);
});

test("longer than 60 seconds", async (t) => {
  const { api, mf, clock } = await setupClock(t);
  const answer = {
    status: 204,
    before: (request: { params: Record<string, string> }) => {
      clock.now += Number(request.params.timeout) * 1000;
    },
  };
  api.answer(answer, answer, answer);
  await assert.rejects(mf.wait(TO, { timeout: 150_000 }), (error: Error) => {
    assert.ok(error instanceof sdk.WaitTimeoutError);
    assert.equal(error.name, "WaitTimeoutError");
    assert.equal(error.message, `No email to ${TO} within 150 seconds`);
    assert.deepEqual([error.to, error.timeout, error.cause], [TO, 150_000, undefined]);
    return true;
  });
  assert.deepEqual(
    api.requests.map((request) => request.params.timeout),
    ["60", "60", "30"],
  );
});

test("the timeout error names the last error", async (t) => {
  const { api, mf, clock, sleeps } = await setupClock(t);
  const pass = () => {
    clock.now += 3000;
  };
  api.answer({ status: 204, before: pass }, { status: 429, json: errorJson("rate_limited", true, 5) });
  await assert.rejects(mf.wait(TO, { timeout: 5000 }), (error: Error) => {
    assert.match(error.message, /within 5 seconds; last error: 429 rate_limited/);
    return error.cause instanceof sdk.RateLimitError;
  });
  assert.deepEqual(sleeps, [2000]); // the 429 asked for 5 s, but only 2 s were left
});

test("other errors are thrown at once", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ status: 401, json: errorJson("unauthorized") });
  await assert.rejects(mf.wait(TO, { timeout: 120_000 }), sdk.AuthenticationError);
  assert.equal(api.requests.length, 1);
});

test("two emails to one address: after skips the first", async (t) => {
  const { api, mf } = await setup(t);
  const inbox = [messageJson({ id: "msg_signup" })];
  const mailbox = ({ params }: { params: Record<string, string> }) => {
    const found = inbox.filter((message) => !params.since || String(message.received_at) >= params.since);
    // The second email arrives while the second wait is open.
    if (params.since && inbox.length === 1) {
      inbox.push(messageJson({ id: "msg_reset", received_at: "2026-11-28T14:03:15.000Z" }));
    }
    return found.length > 0 ? { json: found.at(-1) } : { status: 204 };
  };
  api.answer(mailbox, mailbox, mailbox);
  const first = await mf.wait(TO);
  const second = await mf.wait(TO, { after: first });
  assert.deepEqual([first.id, second.id], ["msg_signup", "msg_reset"]);
  const since = "2026-11-28T14:03:11.124Z";
  assert.deepEqual(
    api.requests.map((request) => request.params.since),
    [undefined, since, since],
  );
});

test("bad arguments send nothing", async (t) => {
  const { api, mf } = await setup(t);
  for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, true, "30"]) {
    await assert.rejects(mf.wait(TO, { timeout: timeout as number }), /timeout must be/, String(timeout));
  }
  await assert.rejects(mf.wait(""), /to must be a non-empty string/);
  await assert.rejects(mf.wait(Promise.resolve(TO) as unknown as string), /to must be a non-empty string/);
  await assert.rejects(mf.wait(TO, 60_000 as unknown as object), /options must be an object/);
  await assert.rejects(mf.wait(TO, null as unknown as object), /options must be an object/);
  await assert.rejects(mf.wait(TO, { from_: "x" } as object), /unknown option "from_"/);
  await assert.rejects(mf.wait(TO, { from: 5 as unknown as string }), /from must be a string/);
  await assert.rejects(mf.wait(TO, { signal: {} as AbortSignal }), /signal must be an AbortSignal/);
  assert.equal(api.requests.length, 0);
});

test("an aborted signal ends the wait at once, during a request and during a sleep", async (t) => {
  const { api, mf } = await setup(t);
  mf._sleep = sleep;
  const reason = new Error("my reason");
  api.answer({ status: 204, delay: 5000 }, { status: 429, json: errorJson("rate_limited", true, 30) });
  for (const requests of [1, 2]) {
    const stop = new AbortController();
    const rejected = assert.rejects(mf.wait(TO, { signal: stop.signal }), (error) => error === reason);
    await until(() => api.requests.length === requests);
    await pause(80);
    assert.equal(getEventListeners(stop.signal, "abort").length, 1);
    const started = performance.now();
    stop.abort(reason);
    await rejected;
    assert.ok(performance.now() - started < 200);
    assert.equal(getEventListeners(stop.signal, "abort").length, 0);
    assert.equal(api.requests.length, requests);
    await assert.rejects(mf.wait(TO, { signal: stop.signal }), (error) => error === reason); // sends nothing
  }
  await until(() => api.disconnects === 1);
});

test("the listener is removed after a wait that ended well", async (t) => {
  const { api, mf } = await setup(t);
  const { signal } = new AbortController();
  api.answer({ json: messageJson() });
  await mf.wait(TO, { signal });
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("close() ends a wait", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ status: 204, delay: 5000 });
  const rejected = assert.rejects(mf.wait(TO), /the client is closed/);
  await until(() => api.requests.length === 1);
  await mf.close();
  await rejected;
  await assert.rejects(mf.wait(TO), /the client is closed/);
});

test("with the real clock: no extra request at the deadline, and the last error is kept", async (t) => {
  const { api, mf } = await setup(t);
  mf._sleep = sleep;
  const calls = Array.from({ length: 10 }, () => {
    api.answer({ status: 503 });
    return mf.wait(TO, { timeout: 300.5 });
  });
  for (const result of await Promise.allSettled(calls)) {
    assert.ok(result.status === "rejected" && result.reason.cause instanceof sdk.APIError);
  }
  assert.equal(api.requests.length, 10);
});

test("an answer that comes a little after the asked time is waited for", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ status: 204, delay: 1200 });
  await assert.rejects(mf.wait(TO, { timeout: 1000 }), (error: Error) => {
    assert.equal(error.name, "WaitTimeoutError");
    return error.cause === undefined;
  });
  assert.equal(api.requests.length, 1);
});

test("an error that is over is not named by the timeout error", async (t) => {
  const { api, mf, clock } = await setupClock(t);
  const pass = () => {
    clock.now += 5000;
  };
  api.answer({ status: 503 }, { status: 204, before: pass });
  await assert.rejects(mf.wait(TO, { timeout: 5000 }), (error: Error) => error.cause === undefined);
  assert.equal(api.requests.length, 2);
});

test("an abort does not hide the error of a test that no longer awaits the wait", async (t) => {
  const { api } = await setup(t);
  api.answer({ status: 204, delay: 2000 });
  await runProgram(`
    import { MailFetch } from "./src/index.ts";
    const stop = new AbortController();
    new MailFetch({ apiKey: "k", baseUrl: "${api.url}" }).wait("a", { signal: stop.signal });
    setTimeout(() => stop.abort(), 100);`);
});
