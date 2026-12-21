import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { type TestContext, test } from "node:test";
import { inspect } from "node:util";
import { sleep } from "../src/http.ts";
import * as sdk from "../src/index.ts";
import { STREAM_TIMES } from "../src/stream-state.ts";
import { type FakeApi, pause, until } from "./fake-api.ts";
import { errorJson, itemJson, messageJson, runProgram, setup } from "./helpers.ts";

const TO = "signup-x7k2m9qa.kd34@pluh.app";
const RETRY = "retry: 3000\n\n";
const LIMITED = { status: 429, json: errorJson("rate_limited", true) };

function event(id: string, changes: object = {}): string {
  return `id: ${id}\nevent: message.received\ndata: ${JSON.stringify(itemJson({ id, ...changes }))}\n\n`;
}

const list = (...items: object[]) => ({ json: { messages: items, next_cursor: null } });

async function ids(events: sdk.Stream, count: number): Promise<string[]> {
  const found = [];
  for (let i = 0; i < count; i++) found.push((await events.nextMessage()).id);
  return found;
}

/** The server saw `count` clients go away before their answer was complete. */
const disconnected = (api: FakeApi, count: number) => until(() => api.disconnects === count);

function shorten(t: TestContext, times: Partial<typeof STREAM_TIMES>): void {
  const before = { ...STREAM_TIMES };
  Object.assign(STREAM_TIMES, times);
  t.after(() => Object.assign(STREAM_TIMES, before));
}

const lastIds = (api: FakeApi) => api.requests.map((request) => request.headers["last-event-id"]);
const paths = (api: FakeApi) => api.requests.map((request) => request.path);

for (const chunked of [true, false]) {
  test(`events arrive at once, ${chunked ? "" : "not "}chunked`, async (t) => {
    const { api, mf } = await setup(t);
    api.answer({ stream: [RETRY, 50, event("m1"), "hold"], chunked });
    const events = await mf.stream({ to: TO });
    const started = performance.now();
    const message = await events.nextMessage();
    assert.ok(performance.now() - started < 1000);
    assert.deepEqual([message.id, message.text, message.code], ["m1", null, "482913"]);
    const [sent] = api.requests;
    assert.deepEqual([sent?.path, sent?.params], ["/v1/stream", { to: TO }]);
    assert.equal(sent?.headers.accept, "text/event-stream");
    assert.equal(sent?.headers["accept-encoding"], "identity");
    assert.equal(sent?.headers["last-event-id"], undefined);
    await events.close();
    await disconnected(api, 1);
  });
}

test("stream() resolves with the first line", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [200, RETRY, "hold"] });
  const started = performance.now();
  await mf.stream({ tag: "signup" });
  assert.ok(performance.now() - started > 150);
  assert.deepEqual(api.requests[0]?.params, { tag: "signup" });
});

test("no first line is a connection error and leaves nothing open", async (t) => {
  shorten(t, { firstLine: 200 });
  const { api, mf } = await setup(t);
  api.answer({ stream: ["hold"] });
  await assert.rejects(mf.stream({ to: TO }), (error: Error) => {
    return (
      error instanceof sdk.MailFetchConnectionError && /sent nothing within 0.2 seconds/.test(error.message)
    );
  });
  await disconnected(api, 1);
  assert.equal(mf._streams.size, 0);
});

test("nextMessage, then for await: only the new one", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [RETRY + event("m1"), 100, event("m2"), "hold"] });
  const events = await mf.stream({ to: TO });
  assert.equal((await events.nextMessage()).id, "m1");
  for await (const message of events) {
    assert.equal(message.id, "m2");
    break;
  }
  assert.equal(api.requests.length, 1);
});

test("after a timeout the same stream goes on, and the pending read is not lost", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [RETRY, 500, event("m1"), "hold"] });
  const events = await mf.stream({ to: TO, timeout: 200 });
  await assert.rejects(events.nextMessage(), (error: Error) => {
    return error instanceof sdk.WaitTimeoutError && /within 0.2 seconds/.test(error.message);
  });
  await pause(600); // the email arrives while nobody asks
  assert.equal((await events.nextMessage()).id, "m1");
  assert.equal(api.requests.length, 1);
});

test("other events and comments are ignored", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [`${RETRY}: ping\n\nevent: other\ndata: {}\n\n${event("m1")}`, "hold"] });
  assert.deepEqual(await ids(await mf.stream({ to: TO }), 1), ["m1"]);
});

test("an event that is not a message is an error, but the ones around it are not lost", async (t) => {
  const { api, mf } = await setup(t);
  const bad = "id: x\nevent: message.received\ndata: no json\n\n";
  api.answer({ stream: [RETRY + event("m1") + bad + event("m2"), 50, event("m3"), "hold"] });
  const events = await mf.stream({ to: TO });
  assert.deepEqual(await ids(events, 2), ["m1", "m2"]);
  await assert.rejects(events.nextMessage(), /Unexpected response/);
  assert.deepEqual(await ids(events, 1), ["m3"]);
});

test("a bad event is reported once, not again after a reconnect", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [`${RETRY}id: bad\nevent: message.received\ndata: {}\n\n`, 50, "cut"] });
  api.answer({ stream: [RETRY + event("m1"), "hold"] });
  const events = await mf.stream({ to: TO });
  await assert.rejects(events.nextMessage(), /Unexpected response/);
  assert.deepEqual(await ids(events, 1), ["m1"]);
  assert.deepEqual(lastIds(api), [undefined, "bad"]);
});

// ---------------------------------------------------------------- reconnecting

test("a cut after an event", async (t) => {
  const { api, mf, sleeps } = await setup(t);
  api.answer({ stream: [RETRY + event("m1"), "cut"] });
  api.answer({ stream: [`retry: 1500\n\n${event("m1")}${event("m2")}`, "cut"] }); // m1 again
  api.answer({ stream: [RETRY + event("m3"), "hold"] });
  assert.deepEqual(await ids(await mf.stream({ to: TO }), 3), ["m1", "m2", "m3"]);
  assert.deepEqual(lastIds(api), [undefined, "m1", "m2"]);
  assert.deepEqual(sleeps, [3000, 1500]);
});

test("a cut inside an event, and a clean end", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [RETRY + event("m1") + event("m2").slice(0, 40), "cut"] });
  api.answer({ stream: [RETRY + event("m2")] });
  api.answer({ stream: [RETRY + event("m3"), "hold"] });
  assert.deepEqual(await ids(await mf.stream({ to: TO }), 3), ["m1", "m2", "m3"]);
  assert.deepEqual(lastIds(api), [undefined, "m1", "m2"]);
});

test("a cut before the first byte of a reconnect", async (t) => {
  const { api, mf, sleeps } = await setup(t);
  api.answer({ stream: [RETRY + event("m1"), "cut"] }, { stream: ["cut"] });
  api.answer({ stream: [RETRY + event("m2"), "hold"] });
  assert.deepEqual(await ids(await mf.stream({ to: TO }), 2), ["m1", "m2"]);
  assert.deepEqual(sleeps, [3000, 3000]);
  assert.deepEqual(lastIds(api), [undefined, "m1", "m1"]);
});

test("silence is a dead connection, but not while nobody reads", async (t) => {
  shorten(t, { silence: 400 });
  const { api, mf } = await setup(t);
  const ping = ": ping\n\n";
  api.answer({ stream: [RETRY, 200, ping, 200, ping, 200, event("m1"), 800, event("m2"), "hold"] });
  api.answer({ stream: [RETRY + event("m3"), "hold"] });
  const events = await mf.stream({ to: TO });
  assert.deepEqual(await ids(events, 1), ["m1"]); // 600 ms, but never 400 ms of silence
  await pause(600); // longer than the limit, and m2 comes 200 ms into the next call
  assert.deepEqual(await ids(events, 1), ["m2"]);
  assert.equal(api.requests.length, 1);
  assert.deepEqual(await ids(events, 1), ["m3"]); // now the server is silent
  assert.equal(api.requests.length, 2);
  await disconnected(api, 1);
});

test("a server that never answers", async (t) => {
  shorten(t, { silence: 200 });
  const { api, mf } = await setup(t);
  api.answer({ delay: 10_000 });
  await assert.rejects(mf.stream({ to: TO }), /no answer for 0.2 seconds/);
  await disconnected(api, 1);
});

test("an email, then a cut, while nobody reads: noticed at once, and the email is not lost", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [RETRY + event("m1"), 50, event("m2"), "cut"] });
  api.answer({ stream: [RETRY + event("m2"), "hold"] });
  const events = await mf.stream({ to: TO });
  assert.deepEqual(await ids(events, 1), ["m1"]);
  await until(async () => (await api.connections()) === 0);
  await pause(50);
  const started = performance.now();
  assert.deepEqual(await ids(events, 1), ["m2"]);
  assert.ok(performance.now() - started < 2000);
  assert.equal(lastIds(api).length, 2);
});

test("an error answer that never ends", async (t) => {
  shorten(t, { firstLine: 200 });
  const { api, mf } = await setup(t);
  api.answer({ status: 503, stall: 10_000 }, { status: 204 });
  await assert.rejects(mf.stream({ to: TO }), { name: "APIError", code: "http_503" });
  await disconnected(api, 1);
  await assert.rejects(mf.stream({ to: TO }), /The stream answered 204, not 200/);
});

test("close() and an abort during a gap fill end the list request too", async (t) => {
  for (const how of ["close", "abort"]) {
    const { api, mf } = await setup(t);
    api.answer({ stream: [RETRY, "cut"] }, { stream: [RETRY, "hold"] }, { delay: 10_000, ...list() });
    const stop = new AbortController();
    const events = await mf.stream({ to: TO, signal: stop.signal });
    const rejected = assert.rejects(events.nextMessage(), how === "close" ? CLOSED : { name: "AbortError" });
    await until(() => api.requests.length === 3);
    if (how === "close") await events.close();
    else stop.abort();
    await rejected;
    await disconnected(api, 3); // the cut one, the open stream and the list
    await pause(50);
    assert.equal(api.requests.length, 3);
  }
});

const GAP = { received_at: "2026-11-28T14:03:11.123Z" };
const LIVE = { received_at: "2026-11-28T14:03:12.456Z" };

test("a cut before the first event: the list fills the gap, oldest first", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [RETRY, "cut"] });
  api.answer({ stream: [RETRY, 100, event("m_gap") + event("m_new"), "hold"] });
  api.answer(list(itemJson({ id: "m_gap2" }), itemJson({ id: "m_gap" })));
  assert.deepEqual(await ids(await mf.stream({ to: TO }), 3), ["m_gap", "m_gap2", "m_new"]);
  assert.deepEqual(paths(api), ["/v1/stream", "/v1/stream", "/v1/messages"]);
  assert.deepEqual(lastIds(api), [undefined, undefined, undefined]);
  const params = api.requests[2]?.params ?? {};
  assert.deepEqual([params.to, params.limit], [TO, "100"]);
  assert.ok(Math.abs(Date.now() - Date.parse(params.since ?? "") - 1000) < 5000);
  assert.equal(api.requests[2]?.headers.connection, "close"); // not a kept connection
});

test("a gap of two pages, with a live event in the first chunk", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [RETRY, "cut"] }, { stream: [RETRY + event("m_live", LIVE), "hold"] });
  api.answer({ json: { messages: [itemJson({ id: "m_live", ...LIVE })], next_cursor: "c1" } });
  api.answer(list(itemJson({ id: "m_gap", ...GAP })));
  const events = await mf.stream({ to: TO, timeout: 300 });
  assert.deepEqual(await ids(events, 2), ["m_gap", "m_live"]);
  await assert.rejects(events.nextMessage(), sdk.WaitTimeoutError); // nothing twice
  assert.equal(api.requests[3]?.params.cursor, "c1");
});

test("a gap fill that failed is done after the next reconnect", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [RETRY, "cut"] }, { stream: [RETRY + event("m_live", LIVE), "hold"] });
  api.answer({ cut: true }, { cut: true }, { cut: true });
  api.answer({ stream: [RETRY + event("m_live", LIVE), "hold"] }); // replayed
  api.answer(list(itemJson({ id: "m_live", ...LIVE }), itemJson({ id: "m_gap", ...GAP })));
  const events = await mf.stream({ to: TO, timeout: 300 });
  assert.deepEqual(await ids(events, 2), ["m_gap", "m_live"]);
  await assert.rejects(events.nextMessage(), sdk.WaitTimeoutError);
  assert.equal(lastIds(api)[5], "m_live");
  assert.equal(paths(api)[6], "/v1/messages");
});

test("without a Date there is no gap fill", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [RETRY, "cut"], date: false }, { stream: [RETRY + event("m1"), "hold"], date: false });
  assert.deepEqual(await ids(await mf.stream({ to: TO }), 1), ["m1"]);
  assert.deepEqual(paths(api), ["/v1/stream", "/v1/stream"]);
});

test("a fatal error on a reconnect ends the stream", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [RETRY + event("m1"), "cut"] }, { status: 401, json: errorJson("unauthorized") });
  const events = await mf.stream({ to: TO });
  await events.nextMessage();
  await assert.rejects(events.nextMessage(), sdk.AuthenticationError);
  await assert.rejects(events.nextMessage(), /the stream ended after an error: 401 unauthorized/);
  assert.equal(api.requests.length, 2);
  assert.equal(mf._streams.size, 0);
});

test("a 429 at the first connection is thrown, on a reconnect it is retried three times", async (t) => {
  const { api, mf, sleeps } = await setup(t);
  api.answer(LIMITED);
  await assert.rejects(mf.stream({ to: TO }), sdk.RateLimitError);
  assert.deepEqual([api.requests.length, sleeps.length], [1, 0]);
  api.answer({ stream: [RETRY + event("m1"), "cut"] }, LIMITED, LIMITED);
  api.answer({ stream: [RETRY + event("m2"), "cut"] }, LIMITED, LIMITED, LIMITED, LIMITED);
  const events = await mf.stream({ to: TO });
  assert.deepEqual(await ids(events, 2), ["m1", "m2"]);
  assert.deepEqual(sleeps, [3000, 1000, 2000]);
  await assert.rejects(events.nextMessage(), sdk.RateLimitError);
  assert.deepEqual(sleeps.slice(3), [3000, 1000, 2000, 4000]);
});

test("reconnecting gives up after the limit", async (t) => {
  shorten(t, { reconnectFor: 10_000 });
  const { api, mf } = await setup(t);
  let time = 0;
  mf._now = () => time;
  mf._sleep = async (ms) => {
    time += ms;
  };
  api.answer({ stream: [RETRY + event("m1"), "cut"] });
  for (let i = 0; i < 4; i++) api.answer({ status: 503, body: "deploying" });
  const events = await mf.stream({ to: TO });
  await events.nextMessage();
  await assert.rejects(events.nextMessage(), (error: Error) => {
    assert.match(error.message, /could not reconnect for 10 seconds; last error: 503/);
    return error instanceof sdk.MailFetchConnectionError && error.cause instanceof sdk.APIError;
  });
  assert.equal(api.requests.length, 5);
});

test("after a long pause it tries again before it gives up", async (t) => {
  const { api, mf } = await setup(t);
  let time = 0;
  mf._now = () => time;
  api.answer({ stream: [RETRY + event("m1"), "cut"] }, { status: 503 }, { status: 503 }, { status: 503 });
  api.answer({ stream: [RETRY + event("m2"), "hold"] });
  const events = await mf.stream({ to: TO, timeout: 200 });
  await events.nextMessage();
  let slept = 0;
  mf._sleep = (ms, signal) => (++slept < 3 ? Promise.resolve() : sleep(ms, signal));
  await assert.rejects(events.nextMessage(), sdk.WaitTimeoutError);
  time = 100_000; // the test did something else, and the API is back
  assert.deepEqual(await ids(events, 1), ["m2"]);
});

test("the gap fill keeps to the timeout, and the next call does it again", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [RETRY, "cut"] }, { stream: [RETRY, "hold"] });
  api.answer({ delay: 10_000, ...list() }, list(itemJson({ id: "m_gap" })));
  const events = await mf.stream({ to: TO, timeout: 300 });
  const started = performance.now();
  await assert.rejects(events.nextMessage(), sdk.WaitTimeoutError);
  assert.ok(performance.now() - started < 1500);
  assert.deepEqual(await ids(events, 1), ["m_gap"]);
  assert.deepEqual(paths(api), ["/v1/stream", "/v1/stream", "/v1/messages", "/v1/messages"]);
});

test("a message in the gap that cannot be read does not block the others", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [RETRY, "cut"] }, { stream: [RETRY + event("m_live", LIVE), "hold"] });
  api.answer(list({ id: "bad" }, itemJson({ id: "m_gap", ...GAP })));
  const events = await mf.stream({ to: TO, timeout: 300 });
  assert.deepEqual(await ids(events, 2), ["m_gap", "m_live"]);
  await assert.rejects(events.nextMessage(), /Unexpected response/);
  await assert.rejects(events.nextMessage(), sdk.WaitTimeoutError);
});

test("a timeout while reconnecting names the reason", async (t) => {
  const { api, mf } = await setup(t);
  mf._sleep = sleep;
  api.answer({ stream: [RETRY, "cut"] }, { status: 503 }, { status: 503 });
  const events = await mf.stream({ to: TO, timeout: 200 });
  const started = performance.now();
  await assert.rejects(events.nextMessage(), (error: Error) => {
    return error instanceof sdk.WaitTimeoutError && error.cause instanceof sdk.APIError;
  });
  assert.ok(performance.now() - started < 1500); // not the 3 s of "retry:"
});

// ---------------------------------------------------------------- the end of a stream

const HOLD = { stream: [RETRY + event("m1"), "hold"] };
const CLOSED = { name: "MailFetchError", message: "the stream is closed" };

test("leaving for await in any way closes the connection", async (t) => {
  const { api, mf } = await setup(t);
  const loops: ((events: sdk.Stream) => Promise<unknown>)[] = [
    async (events) => {
      for await (const _message of events) break;
    },
    async (events) => {
      for await (const message of events) return message;
    },
    async (events) => {
      for await (const _message of events) throw new Error("mine");
    },
    async (events) => {
      for await (const _message of events); // until the WaitTimeoutError
    },
  ];
  const results = [];
  for (const [index, loop] of loops.entries()) {
    api.answer(HOLD);
    const events = await mf.stream({ to: TO, timeout: 200 });
    results.push(await loop(events).catch((error) => error.name + error.message.slice(0, 4)));
    await disconnected(api, index + 1);
    await assert.rejects(events.nextMessage(), CLOSED);
  }
  assert.equal(results[2], "Errormine");
  assert.match(results[3] as string, /^WaitTimeoutError/);
  assert.equal(mf._streams.size, 0);
});

test("an error between stream() and the loop: close() and dispose leave nothing open", async (t) => {
  const { api, mf } = await setup(t);
  api.answer(HOLD, HOLD);
  const withFinally = async () => {
    const events = await mf.stream({ to: TO });
    try {
      throw new Error("sign-up failed");
    } finally {
      await events.close();
    }
  };
  // What "await using" does; Node 22 cannot run the syntax itself.
  const withDispose = async () => {
    const events = await mf.stream({ to: TO });
    try {
      throw new Error("sign-up failed");
    } finally {
      await events[Symbol.asyncDispose]();
    }
  };
  await assert.rejects(withFinally(), /sign-up failed/);
  await disconnected(api, 1);
  await assert.rejects(withDispose(), /sign-up failed/);
  await disconnected(api, 2);
  await until(async () => (await api.connections()) === 0);
});

test("mf.close() closes every open stream, also a waiting one and one that is connecting", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [RETRY, "hold"] }, { stream: [RETRY, "hold"] }, { stream: ["hold"] });
  await mf.stream({ to: TO });
  const waiting = assert.rejects((await mf.stream({ to: TO })).nextMessage(), /the client is closed/);
  const connecting = assert.rejects(mf.stream({ to: TO }), /the client is closed/);
  await until(() => api.requests.length === 3);
  await mf.close();
  await Promise.all([waiting, connecting]);
  await disconnected(api, 3);
  await assert.rejects(mf.stream({ to: TO }), /the client is closed/);
});

test("close() ends a waiting call at once, also during the sleep before a reconnect", async (t) => {
  const { api, mf } = await setup(t);
  mf._sleep = sleep;
  api.answer({ stream: [RETRY, "hold"] }, { stream: [RETRY, "cut"] });
  for (let i = 0; i < 2; i++) {
    const events = await mf.stream({ to: TO });
    const rejected = assert.rejects(events.nextMessage(), CLOSED);
    await pause(80);
    const started = performance.now();
    await events.close();
    await events.close(); // twice is fine
    await rejected;
    assert.ok(performance.now() - started < 500);
    await assert.rejects(events.nextMessage(), CLOSED);
  }
  assert.equal(api.requests.length, 2);
});

test("the signal ends the stream at any time", async (t) => {
  const { api, mf } = await setup(t);
  const reason = new Error("my reason");
  const isReason = (error: unknown) => error === reason;
  const listeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;

  api.answer(HOLD); // while nobody waits
  let stop = new AbortController();
  let events = await mf.stream({ to: TO, signal: stop.signal });
  stop.abort(reason);
  await disconnected(api, 1);
  await assert.rejects(events.nextMessage(), isReason);
  assert.equal(listeners(stop.signal), 0);
  await assert.rejects(mf.stream({ to: TO, signal: stop.signal }), isReason);
  assert.equal(api.requests.length, 1);

  api.answer({ stream: [RETRY, "hold"] }); // while nextMessage() waits
  stop = new AbortController();
  events = await mf.stream({ to: TO, signal: stop.signal });
  const waiting = assert.rejects(events.nextMessage(), isReason);
  await pause(30);
  stop.abort(reason);
  await waiting;
  await disconnected(api, 2);

  api.answer({ stream: ["hold"] }); // while connecting
  stop = new AbortController();
  const connecting = assert.rejects(mf.stream({ to: TO, signal: stop.signal }), isReason);
  await until(() => api.requests.length === 3);
  stop.abort(reason);
  await connecting;
  await disconnected(api, 3);

  api.answer(HOLD); // the listener is removed by close()
  stop = new AbortController();
  events = await mf.stream({ to: TO, signal: stop.signal });
  assert.equal(listeners(stop.signal), 1);
  await events.close();
  assert.equal(listeners(stop.signal), 0);
});

test("a second reader is refused, the first one goes on", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ stream: [RETRY, 300, event("m1") + event("m2"), "hold"] });
  const events = await mf.stream({ to: TO });
  const first = events.nextMessage();
  await assert.rejects(events.nextMessage(), /already waiting/);
  await assert.rejects(async () => {
    for await (const _message of events);
  }, /already waiting/);
  assert.equal((await first).id, "m1");
  const iterator = events[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value?.id, "m2");
  const waiting = assert.rejects(iterator.next(), CLOSED);
  await assert.rejects(iterator.next(), /already waiting/);
  await events.close();
  await waiting;
});

test("wait() works while a stream is open", async (t) => {
  const { api, mf } = await setup(t);
  api.answer(HOLD, { json: messageJson() });
  await mf.stream({ to: TO });
  assert.equal((await mf.wait(TO)).code, "482913");
});

test("bad arguments", async (t) => {
  const { api, mf } = await setup(t);
  const signal = new AbortController().signal;
  for (const options of [
    { to: "" },
    { tag: "" },
    { to: Promise.resolve(TO) },
    { timeout: 0 },
    { timeout: -1 },
    { timeout: Number.POSITIVE_INFINITY, signal },
    { from: "x" },
    { signal: {} },
    TO,
  ]) {
    await assert.rejects(mf.stream(options as object), TypeError, inspect(options));
  }
  assert.equal(getEventListeners(signal, "abort").length, 0);
  assert.deepEqual([api.requests.length, mf._streams.size], [0, 0]);
});

test("timeout: null waits without a limit; a very long timeout works too", async (t) => {
  const { api, mf } = await setup(t);
  for (const timeout of [null, 3_000_000_000]) {
    api.answer({ stream: [RETRY, 100, event("m1"), "hold"] });
    assert.equal((await (await mf.stream({ timeout })).nextMessage()).id, "m1");
  }
});

test("inspect", async (t) => {
  const { api, mf } = await setup(t);
  api.answer(HOLD);
  const events = await mf.stream({ to: TO });
  assert.equal(inspect(events), `Stream({"to":"${TO}"}, open)`);
  await events.close();
  assert.match(inspect(events), /closed/);
});

test("no unhandled rejection, and the process ends by itself after close()", async (t) => {
  const { api } = await setup(t);
  api.answer({ stream: [RETRY, "hold"] }, { stream: [RETRY, "hold"] }, { stream: [RETRY, 100, "cut"] });
  const output = await runProgram(`
    import { MailFetch } from "./src/index.ts";
    const mf = new MailFetch({ apiKey: "k", baseUrl: "${api.url}" });
    const first = await mf.stream();
    first.nextMessage(); // nobody awaits it
    const second = await mf.stream();
    second[Symbol.asyncIterator]().next();
    const third = await mf.stream(); // cut while nobody reads
    await new Promise((resolve) => setTimeout(resolve, 300));
    await first.close();
    await mf.close();
    console.log("done");`);
  assert.equal(output.trim(), "done");
});
