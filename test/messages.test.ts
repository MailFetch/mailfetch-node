import assert from "node:assert/strict";
import { test } from "node:test";
import { errorJson, itemJson, messageJson, setup } from "./helpers.ts";

const TO = "signup-x7k2m9qa.kd34@pluh.app";

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const item of items) all.push(item);
  return all;
}

const page = (ids: string[], cursor: string | null) => ({
  json: { messages: ids.map((id) => itemJson({ id })), next_cursor: cursor },
});

test("get", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ json: messageJson({ headers: { subject: ["Hi"] }, new_field: 1 }) }, { json: messageJson() });
  const message = await mf.messages.get("msg_1", { headers: true });
  assert.deepEqual(message.headers, { subject: ["Hi"] });
  assert.equal(message.link, "https://pluh.app/verify?token=abc123");
  assert.equal(message.from.address, "no-reply@pluh.app");
  assert.equal(message.attachments[0]?.contentType, "application/pdf");
  assert.equal(message.receivedAt.toISOString(), "2026-11-28T14:03:11.123Z");
  assert.deepEqual(
    [api.requests[0]?.path, api.requests[0]?.params],
    ["/v1/messages/msg_1", { include: "headers" }],
  );
  assert.equal((await mf.messages.get("msg_1")).headers, null);
  assert.deepEqual(api.requests[1]?.params, {});
});

test("without codes and links", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ json: messageJson({ codes: [], links: [], from: { address: null, name: null } }) });
  const message = await mf.messages.get("msg_1");
  assert.deepEqual([message.code, message.link, message.from.address], [null, null, null]);
});

test("a message without a required field is a clear error", async (t) => {
  const { api, mf } = await setup(t);
  for (const field of ["id", "from", "codes", "received_at", "attachments"]) {
    const json = messageJson();
    delete json[field];
    api.answer({ json });
    await assert.rejects(mf.messages.get("msg_1"), new RegExp(`Unexpected response .*${field} is missing`));
  }
});

test("list follows the pages", async (t) => {
  const { api, mf } = await setup(t);
  api.answer(page(["m1", "m2"], "c1"), page(["m3"], null));
  const messages = await collect(mf.messages.list({ to: TO }));
  assert.deepEqual(
    messages.map((message) => message.id),
    ["m1", "m2", "m3"],
  );
  assert.ok(messages.every((m) => m.text === null && m.html === null && m.headers === null));
  assert.deepEqual(api.requests[0]?.params, { to: TO, limit: "100" });
  assert.deepEqual(api.requests[1]?.params, { to: TO, limit: "100", cursor: "c1" });
});

test("limit is the total", async (t) => {
  const { api, mf } = await setup(t);
  api.answer(page(["m1", "m2", "m3"], "c1"), page(["n1", "n2"], "c2"));
  const messages = await collect(mf.messages.list({ tag: "signup", limit: 5 }));
  assert.equal(messages.length, 5);
  assert.deepEqual(
    api.requests.map((request) => request.params.limit),
    ["5", "2"],
  );
});

test("break asks for no further page", async (t) => {
  const { api, mf } = await setup(t);
  api.answer(page(["m1", "m2"], "c1"));
  for await (const message of mf.messages.list()) {
    assert.equal(message.id, "m1");
    break;
  }
  assert.equal(api.requests.length, 1);
});

test("list checks its arguments at the call", async (t) => {
  const { api, mf } = await setup(t);
  const list = (options: unknown) => () => mf.messages.list(options as object);
  for (const limit of [0, -1, 1.5, Number.NaN, "5"])
    assert.throws(list({ limit }), /limit must be/, String(limit));
  assert.throws(list({ since: "2026-11-28" }), /since must be a valid Date/);
  assert.throws(list({ to: Promise.resolve(TO) }), /to must be a string/);
  assert.throws(list(TO), /options must be an object/);
  assert.throws(list({ from_: "x" }), /unknown option/);
  assert.equal(api.requests.length, 0);
});

test("raw and attachment are the bytes", async (t) => {
  const { api, mf } = await setup(t);
  const pdf = Buffer.from([37, 80, 68, 70, 0, 255]);
  api.answer({ body: "From: a\r\n\r\nbody" }, { body: pdf });
  assert.equal((await mf.messages.raw("msg_1")).toString(), "From: a\r\n\r\nbody");
  assert.deepEqual(await mf.messages.attachment("msg/1", "att_1"), pdf);
  assert.deepEqual(
    api.requests.map((request) => request.target),
    ["/v1/messages/msg_1/raw", "/v1/messages/msg%2F1/attachments/att_1"],
  );
});

test("an attachment that cannot be served is not retried", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ status: 500, json: errorJson("attachment_mismatch") });
  await assert.rejects(mf.messages.attachment("msg_1", "att_1"), { code: "attachment_mismatch" });
  assert.equal(api.requests.length, 1);
});

test("delete and deleteAll", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ status: 503 }, { status: 404, json: errorJson("not_found") }, { status: 204 });
  assert.equal(await mf.messages.delete("msg_1"), undefined); // done by the first attempt
  assert.equal(await mf.messages.deleteAll(TO), undefined);
  assert.deepEqual(
    api.requests.map((request) => [request.method, request.path, request.params]),
    [
      ["DELETE", "/v1/messages/msg_1", {}],
      ["DELETE", "/v1/messages/msg_1", {}],
      ["DELETE", "/v1/messages", { to: TO }],
    ],
  );
});

test("ids that would change the path are refused", async (t) => {
  const { api, mf } = await setup(t);
  for (const id of ["", ".", "..", undefined as unknown as string]) {
    await assert.rejects(mf.messages.delete(id), TypeError);
    await assert.rejects(mf.messages.get(id), TypeError);
    await assert.rejects(mf.messages.attachment("msg_1", id), TypeError);
  }
  await assert.rejects(mf.messages.deleteAll(""), TypeError);
  assert.equal(api.requests.length, 0);
});

test("a closed client", async (t) => {
  const { api, mf } = await setup(t);
  api.answer(page(["m1"], "c1"));
  const running = mf.messages.list();
  await running.next();
  await mf.close();
  const closed = /the client is closed/;
  await assert.rejects(running.next(), closed);
  assert.throws(() => mf.messages.list(), closed);
  await assert.rejects(mf.messages.get("m"), closed);
  await assert.rejects(mf.messages.raw("m"), closed);
  await assert.rejects(mf.messages.attachment("m", "a"), closed);
  await assert.rejects(mf.messages.delete("m"), closed);
  await assert.rejects(mf.messages.deleteAll(TO), closed);
});

test("since is read once, at the call", async (t) => {
  const { api, mf } = await setup(t);
  api.answer(page(["m1"], "c1"), page(["m2"], null));
  const since = new Date("2026-11-28T14:00:00Z");
  for await (const _message of mf.messages.list({ since })) since.setTime(0);
  assert.deepEqual(
    api.requests.map((request) => request.params.since),
    ["2026-11-28T14:00:00.000Z", "2026-11-28T14:00:00.000Z"],
  );
});
