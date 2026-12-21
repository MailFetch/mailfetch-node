import assert from "node:assert/strict";
import { test } from "node:test";
import * as sdk from "../src/index.ts";
import { addressJson, errorJson, setup } from "./helpers.ts";

test("claim, list and release", async (t) => {
  const { api, mf } = await setup(t);
  api.answer({ status: 201, json: addressJson() }, { json: { addresses: [addressJson()] } }, { status: 204 });
  const address = await mf.addresses.claim("john", "pluh.app");
  assert.deepEqual(address, {
    id: "adr_1",
    address: "john@pluh.app",
    local: "john",
    domain: "pluh.app",
    createdAt: new Date("2026-11-28T10:15:00Z"),
  });
  assert.deepEqual(await mf.addresses.list(), [address]);
  assert.equal(await mf.addresses.release(address.address), undefined);
  assert.deepEqual(
    api.requests.map((request) => [request.method, request.target]),
    [
      ["POST", "/v1/addresses"],
      ["GET", "/v1/addresses"],
      ["DELETE", "/v1/addresses/john%40pluh.app"],
    ],
  );
  assert.deepEqual(JSON.parse(api.requests[0]?.body ?? ""), { local: "john", domain: "pluh.app" });
  assert.equal(api.requests[0]?.headers["content-type"], "application/json");
});

test("a claim is sent again after a cut and after a 429", async (t) => {
  const { api, mf, sleeps } = await setup(t);
  const limited = { status: 429, json: errorJson("rate_limited", true, 2) };
  api.answer({ cut: true }, limited, { status: 201, json: addressJson() });
  assert.equal((await mf.addresses.claim("john", "pluh.app")).id, "adr_1");
  assert.deepEqual(sleeps, [500, 2000]);
  assert.equal(new Set(api.requests.map((request) => request.body)).size, 1);
});

test("errors", async (t) => {
  const { api, mf } = await setup(t);
  api.answer(
    { status: 409, json: errorJson("address_taken") },
    { status: 402, json: errorJson("limit_reached") },
  );
  await assert.rejects(mf.addresses.claim("john", "pluh.app"), sdk.ConflictError);
  await assert.rejects(mf.addresses.claim("john", "pluh.app"), sdk.LimitReachedError);
  await assert.rejects(mf.addresses.claim("", "pluh.app"), TypeError);
  await assert.rejects(mf.addresses.claim("john", undefined as unknown as string), TypeError);
  await assert.rejects(mf.addresses.release(""), TypeError);
  assert.equal(api.requests.length, 2);
  await mf.close();
  for (const call of [
    () => mf.addresses.claim("john", "pluh.app"),
    () => mf.addresses.list(),
    () => mf.addresses.release("john@pluh.app"),
  ]) {
    await assert.rejects(call(), /the client is closed/);
  }
});
