import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { inspect } from "node:util";
import { runInNewContext } from "node:vm";
import * as sdk from "../src/index.ts";
import { deliveryJson, errorJson, setup, webhookJson } from "./helpers.ts";

const { parseWebhook, verifyWebhook } = sdk;
const SECRET = `whsec_TESTKEY${"A".repeat(36)}`;
const URL = "https://example.com/mailfetch-hook";

test("create: the secret is there, but in no output", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ status: 201, json: webhookJson({ secret: SECRET }) });
  const created = await mf.webhooks.create(URL, { filterTo: "signup" });
  assert.equal(created.secret, SECRET);
  const { secret } = created;
  assert.equal(secret, SECRET);
  for (const shown of [
    inspect(created),
    JSON.stringify(created),
    String(created),
    JSON.stringify({ ...created }),
  ]) {
    assert.ok(!shown.includes(SECRET));
  }
  assert.equal(created.filterTo, "signup");
  assert.equal(created.createdAt.toISOString(), "2026-11-28T10:15:00.000Z");
  assert.deepEqual([api.requests[0]?.method, api.requests[0]?.path], ["POST", "/v1/webhooks"]);
  assert.deepEqual(JSON.parse(api.requests[0]?.body ?? ""), { url: URL, filter_to: "signup" });
});

test("create is never sent again after a cut or a 503, but after a 429", async (t) => {
  const { api, mf, sleeps } = await setup(t);
  api.answer({ cut: true });
  await assert.rejects(mf.webhooks.create(URL), (error: Error) => {
    return error instanceof sdk.MailFetchConnectionError && /check webhooks\.list\(\)/.test(error.message);
  });
  api.answer({ status: 503, body: "deploying" });
  await assert.rejects(mf.webhooks.create(URL), sdk.APIError);
  assert.deepEqual([api.requests.length, sleeps.length], [2, 0]);
  const limited = { status: 429, json: errorJson("rate_limited", true, 1) };
  api.answer(limited, { status: 201, json: webhookJson({ secret: SECRET }) });
  assert.equal((await mf.webhooks.create(URL)).id, "whk_1");
  assert.deepEqual(sleeps, [1000]);
  assert.ok(api.requests.every((request) => request.headers.connection === "close")); // never a kept connection
  assert.deepEqual(JSON.parse(api.requests[3]?.body ?? ""), { url: URL, filter_to: null });
});

test("create checks its arguments", async (t) => {
  const { api, mf } = await setup(t);
  await assert.rejects(mf.webhooks.create(""), TypeError);
  await assert.rejects(
    mf.webhooks.create(URL, { filter_to: "signup" } as object),
    /unknown option "filter_to"/,
  );
  await assert.rejects(mf.webhooks.create(URL, { filterTo: 5 as unknown as string }), /filterTo must be/);
  assert.equal(api.requests.length, 0);
});

test("list, delete, enable and test", async (t) => {
  const { api, mf } = await setup(t);
  api.answer(
    { json: { webhooks: [webhookJson(), webhookJson({ id: "whk_2", filter_to: null })] } },
    { status: 204 },
    { json: webhookJson({ failing_since: "2026-11-28T10:15:00Z" }) },
    { status: 201, json: deliveryJson() },
  );
  const webhooks = await mf.webhooks.list();
  assert.deepEqual(
    webhooks.map((webhook) => [webhook.id, webhook.filterTo]),
    [
      ["whk_1", "signup"],
      ["whk_2", null],
    ],
  );
  assert.equal(await mf.webhooks.delete("whk_1"), undefined);
  assert.equal((await mf.webhooks.enable("whk_1")).failingSince?.getTime(), Date.UTC(2026, 10, 28, 10, 15));
  const delivery = await mf.webhooks.test("whk_1");
  assert.deepEqual([delivery.test, delivery.messageId, delivery.deliveredAt], [true, null, null]);
  assert.deepEqual(
    api.requests.map((request) => [request.method, request.path]),
    [
      ["GET", "/v1/webhooks"],
      ["DELETE", "/v1/webhooks/whk_1"],
      ["POST", "/v1/webhooks/whk_1/enable"],
      ["POST", "/v1/webhooks/whk_1/test"],
    ],
  );
});

test("deliveries follow the pages up to the limit", async (t) => {
  const { api, mf } = await setup(t);
  const page = (ids: string[], cursor: string) => ({
    json: { deliveries: ids.map((id) => deliveryJson({ id })), next_cursor: cursor },
  });
  api.answer(page(["d1", "d2"], "c1"), page(["d3", "d4"], "c2"));
  const ids = [];
  for await (const delivery of mf.webhooks.deliveries("whk_1", { limit: 3 })) ids.push(delivery.id);
  assert.deepEqual(ids, ["d1", "d2", "d3"]);
  assert.deepEqual(
    api.requests.map((request) => request.params),
    [{ limit: "3" }, { limit: "1", cursor: "c1" }],
  );
  assert.equal(api.requests[0]?.path, "/v1/webhooks/whk_1/deliveries");
  assert.throws(() => mf.webhooks.deliveries("whk_1", { limit: 0 }), TypeError);
  assert.throws(() => mf.webhooks.deliveries(""), TypeError);
});

test("retry of a delivery is never sent again", async (t) => {
  const { api, mf, sleeps } = await setup(t);
  api.answer({ cut: true });
  await assert.rejects(mf.webhooks.retry("whk_1", "dlv_1"), /check webhooks\.deliveries\(\)/);
  api.answer({ json: deliveryJson({ attempt: 7 }) });
  assert.equal((await mf.webhooks.retry("whk_1", "dlv_1")).attempt, 7);
  assert.equal(api.requests[1]?.path, "/v1/webhooks/whk_1/deliveries/dlv_1/retry");
  assert.deepEqual([api.requests.length, sleeps.length], [2, 0]);
});

test("the other calls are sent again after a cut and a 503", async (t) => {
  const { api, mf } = await setup(t);
  const calls: [() => Promise<unknown>, object][] = [
    [() => mf.webhooks.list(), { json: { webhooks: [] } }],
    [() => mf.webhooks.deliveries("whk_1").next(), { json: { deliveries: [], next_cursor: null } }],
    [() => mf.webhooks.enable("whk_1"), { json: webhookJson() }],
    [() => mf.webhooks.test("whk_1"), { json: deliveryJson() }],
    [() => mf.webhooks.delete("whk_1"), { status: 404, json: errorJson("not_found") }],
  ];
  for (const [call, answer] of calls) {
    const before = api.requests.length;
    api.answer({ cut: true }, { status: 503 }, answer);
    await call();
    assert.equal(api.requests.length - before, 3);
  }
  api.answer({ status: 404, json: errorJson("not_found") });
  await assert.rejects(mf.webhooks.delete("whk_1"), sdk.NotFoundError);
});

test("a closed client", async (t) => {
  const { api, mf } = await setup(t);
  await mf.close();
  const closed = /the client is closed/;
  await assert.rejects(mf.webhooks.create(URL), closed);
  await assert.rejects(mf.webhooks.list(), closed);
  await assert.rejects(mf.webhooks.delete("w"), closed);
  await assert.rejects(mf.webhooks.enable("w"), closed);
  await assert.rejects(mf.webhooks.test("w"), closed);
  await assert.rejects(mf.webhooks.retry("w", "d"), closed);
  assert.throws(() => mf.webhooks.deliveries("w"), closed);
  assert.equal(api.requests.length, 0);
});

// ---------------------------------------------------------------- verifyWebhook and parseWebhook

// Made by the MailFetch webhook sender with a dummy secret.
const VECTOR = JSON.parse(readFileSync("test/fixtures/webhook_vector.json", "utf8"));
const BODY = Buffer.from(VECTOR.body_base64, "base64");
const [T_PART, V1_PART] = VECTOR.signature.split(",") as [string, string];
const OTHER = `v1=${"0".repeat(64)}`;

/** Set the clock to `seconds` after the signature was made. */
function clockAt(t: TestContext, seconds: number): void {
  t.mock.timers.enable({ apis: ["Date"], now: (VECTOR.t + seconds) * 1000 });
}

const verify = (signature: unknown, body: Uint8Array = BODY) =>
  verifyWebhook(body, signature as string, VECTOR.secret);

test("the vector passes, one changed byte or another secret does not", (t) => {
  clockAt(t, 10);
  assert.equal(verify(VECTOR.signature), true);
  assert.equal(verify(VECTOR.signature, new Uint8Array(BODY)), true);
  const changed = Buffer.from(BODY);
  changed.writeUInt8(changed.readUInt8(100) ^ 1, 100);
  assert.equal(verify(VECTOR.signature, changed), false);
  assert.equal(verifyWebhook(BODY, VECTOR.signature, `${VECTOR.secret}x`), false);
  assert.throws(() => parseWebhook(changed, VECTOR.signature, VECTOR.secret), sdk.WebhookSignatureError);
});

test("bytes from another realm (Jest), and a view into a larger buffer", (t) => {
  clockAt(t, 10);
  const foreign = runInNewContext("Uint8Array.from(bytes)", { bytes: [...BODY] });
  assert.equal(foreign instanceof Uint8Array, false);
  assert.equal(verify(VECTOR.signature, foreign), true);
  const larger = new Uint8Array(BODY.length + 20);
  larger.set(BODY, 10);
  assert.equal(verify(VECTOR.signature, new Uint8Array(larger.buffer, 10, BODY.length)), true);
});

test("the tolerance, in the past and in the future", (t) => {
  for (const [offset, expected] of [
    [300, true],
    [-300, true],
    [300.001, false],
    [-300.001, false],
  ] as const) {
    clockAt(t, offset);
    assert.equal(verify(VECTOR.signature), expected, String(offset));
    assert.equal(verifyWebhook(BODY, VECTOR.signature, VECTOR.secret, { tolerance: 400_000 }), true);
    t.mock.timers.reset();
  }
  clockAt(t, 0);
  assert.equal(verifyWebhook(BODY, VECTOR.signature, VECTOR.secret, { tolerance: 0 }), true);
  for (const tolerance of [Number.NaN, -1, Number.POSITIVE_INFINITY, "300"]) {
    const options = { tolerance: tolerance as number };
    assert.throws(() => verifyWebhook(BODY, VECTOR.signature, VECTOR.secret, options), /tolerance must be/);
  }
});

test("several v1 parts during a rotation", (t) => {
  clockAt(t, 10);
  const signature = (...parts: string[]) => parts.join(",");
  assert.equal(verify(signature(T_PART, OTHER, V1_PART)), true);
  assert.equal(verify(signature(T_PART, V1_PART, OTHER)), true);
  assert.equal(verify(signature(T_PART, OTHER, OTHER)), false);
  assert.equal(verify(signature(T_PART, OTHER, OTHER, OTHER, OTHER, V1_PART)), true); // 5
  assert.equal(verify(signature(T_PART, OTHER, OTHER, OTHER, OTHER, OTHER, V1_PART)), false); // 6
  assert.equal(verify(signature(T_PART, T_PART, V1_PART)), false);
  assert.equal(verify(signature(T_PART, V1_PART, "v1=xyz")), false);
  assert.equal(verify(`${V1_PART}, v0=old, ${T_PART}`), true); // any order, unknown parts
});

test("a missing or malformed header is false", (t) => {
  clockAt(t, 10);
  const malformed = [
    "",
    "garbage",
    `t=,${OTHER}`,
    OTHER,
    T_PART,
    `t=abc,${OTHER}`,
    `${T_PART},v1=${"0".repeat(63)}`,
    `${T_PART},v1=${"G".repeat(64)}`,
    `${T_PART},${V1_PART.toUpperCase().replace("V1", "v1")}`,
    `t=-${VECTOR.t},${V1_PART}`,
    `${T_PART},${V1_PART},`,
    `${T_PART},${V1_PART}\n0`,
    undefined,
    null,
    [VECTOR.signature],
  ];
  for (const signature of malformed) assert.equal(verify(signature), false, String(signature));
  assert.throws(() => parseWebhook(BODY, undefined, VECTOR.secret), sdk.WebhookSignatureError);
});

test("the body and the secret are checked", () => {
  for (const check of [verifyWebhook, parseWebhook]) {
    for (const body of [BODY.toString(), JSON.parse(BODY.toString()), new ArrayBuffer(8), null, undefined]) {
      assert.throws(() => check(body, VECTOR.signature, VECTOR.secret), /body must be the raw request body/);
    }
    for (const secret of ["", undefined, null, Buffer.from("x")]) {
      assert.throws(() => check(BODY, VECTOR.signature, secret as string), /secret must be/);
    }
  }
});

test("parseWebhook", (t) => {
  clockAt(t, 10);
  const event = parseWebhook(BODY, VECTOR.signature, VECTOR.secret);
  assert.deepEqual([event.event, event.test, event.data.code], ["message.received", false, "482913"]);
  assert.equal(event.createdAt.toISOString(), "2026-11-28T14:03:11.000Z");
  assert.equal(event.data.to, "signup.kd34@pluh.app");
  assert.match(event.data.subject ?? "", /— 482913 ✓$/);
});

test("parseWebhook: a test event, and a signed body that is not an event", (t) => {
  clockAt(t, 0);
  const sign = (body: Buffer) =>
    `${T_PART},v1=${createHmac("sha256", SECRET).update(`${VECTOR.t}.`).update(body).digest("hex")}`;
  const parse = (text: string) => parseWebhook(Buffer.from(text), sign(Buffer.from(text)), SECRET);
  const data = JSON.parse(BODY.toString());
  assert.equal(parse(JSON.stringify({ ...data, test: true })).test, true);
  for (const bad of [
    "not json",
    "[]",
    "null",
    '{"event": "message.received"}',
    JSON.stringify({ ...data, test: 1 }),
  ]) {
    assert.throws(
      () => parse(bad),
      (error: Error) => /^Unexpected/.test(error.message) && error.constructor === sdk.MailFetchError,
      bad,
    );
  }
});
