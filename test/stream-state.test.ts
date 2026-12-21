import assert from "node:assert/strict";
import { test } from "node:test";
import * as sdk from "../src/index.ts";
import { type Message, messageFromJson } from "../src/models.ts";
import { inReceivedOrder, StreamState } from "../src/stream-state.ts";
import { itemJson } from "./helpers.ts";

const TO = "signup-x7k2m9qa.kd34@pluh.app";
const message = (id: string, changes: object = {}): Message => messageFromJson(itemJson({ id, ...changes }));
const cut = new sdk.MailFetchConnectionError("cut");
const limited = new sdk.RateLimitError(429, "rate_limited", "m", true, null);
const apiError = (status: number, retryable: boolean) => new sdk.APIError(status, "x", "m", retryable, null);

test("only the last 1000 ids are remembered", () => {
  const state = new StreamState(TO, undefined);
  for (let i = 0; i < 1000; i++) assert.equal(state.accept(message(`m${i}`)), true);
  assert.equal(state.accept(message("m0")), false);
  assert.equal(state.accept(message("m1000")), true); // forgets m0
  assert.equal(state.accept(message("m1")), false);
  assert.equal(state.request().headers?.["Last-Event-ID"], "m1000");
  assert.equal(state.accept(message("m0")), true);
});

test("the gap, from the Date of the first connection", () => {
  const state = new StreamState(TO, undefined);
  assert.equal(state.request().headers?.["Last-Event-ID"], undefined);
  state.onOpen("Sat, 28 Nov 2026 14:03:11 GMT");
  assert.equal(state.gapPending, false);
  state.beginReconnect();
  state.onOpen("Sat, 28 Nov 2026 14:09:00 GMT");
  assert.equal(state.gapPending, true);
  const params = { to: TO, since: "2026-11-28T14:03:10.000Z", limit: "100" };
  assert.deepEqual(state.gapRequest(null).params, params);
  assert.deepEqual(state.gapRequest("c1").params, { ...params, cursor: "c1" });
  state.accept(message("m1")); // a live event before the list was read
  state.beginReconnect();
  assert.equal(state.gapPending, true);
  state.gapPending = false;
  state.beginReconnect();
  assert.equal(state.gapPending, false); // Last-Event-ID covers the rest
});

test("without a valid Date there is no gap fill", () => {
  for (const date of [undefined, "", "garbage 1", "2026"]) {
    const state = new StreamState(undefined, "signup");
    state.onOpen(date);
    state.beginReconnect();
    state.onOpen("Sat, 28 Nov 2026 14:09:00 GMT");
    assert.equal(state.gapPending, false, String(date));
  }
});

test("the delays before a reconnect", () => {
  let state = new StreamState(TO, undefined);
  assert.deepEqual(
    [1, 2, 3, 4].map(() => state.reconnectDelay(limited, 0)),
    [1000, 2000, 4000, null],
  );
  state = new StreamState(TO, undefined);
  state.retry = 1500;
  assert.equal(state.reconnectDelay(cut, 100_000), 1500);
  assert.equal(state.reconnectDelay(apiError(503, true), 159_900), 1500);
  assert.equal(state.reconnectDelay(cut, 160_000, false), 1500); // no attempt in this call yet
  assert.equal(state.reconnectDelay(cut, 160_000), null);
  state.onOpen(undefined);
  assert.equal(state.reconnectDelay(cut, 999_000), 1500);
  for (const status of [401, 403, 404, 422])
    assert.equal(state.reconnectDelay(apiError(status, true), 0), null);
  assert.equal(state.reconnectDelay(apiError(500, false), 0), null);
});

test("the error that ends the stream", () => {
  const state = new StreamState(TO, undefined);
  assert.equal(state.gaveUp(limited), limited);
  const fatal = apiError(401, false);
  assert.equal(state.gaveUp(fatal), fatal);
  for (const error of [cut, apiError(503, true)]) {
    const failure = state.gaveUp(error);
    assert.ok(failure instanceof sdk.MailFetchConnectionError);
    assert.match(failure.message, /could not reconnect for 60 seconds; last error: /);
    assert.equal(failure.cause, error);
  }
});

test("the timeout error names what was waited for", () => {
  const text = (to?: string, tag?: string) => new StreamState(to, tag).timeoutError(1500, null).message;
  assert.equal(text(TO), `No new email to ${TO} on the stream within 1.5 seconds`);
  assert.match(text(undefined, "signup"), /to tag signup on/);
  assert.match(text(), /to the account on/);
  const error = new StreamState(TO, undefined).timeoutError(1500, cut);
  assert.match(error.message, /; last error: cut$/);
  assert.deepEqual([error.to, error.timeout, error.cause], [TO, 1500, cut]);
});

test("the order of a gap fill", () => {
  const messages = [
    message("b", { received_at: "2026-11-28T14:03:12Z" }),
    message("c", { received_at: "2026-11-28T14:03:11Z" }),
    message("a", { received_at: "2026-11-28T14:03:12Z" }),
  ];
  assert.deepEqual(
    inReceivedOrder(messages).map((m) => m.id),
    ["c", "a", "b"],
  );
});
