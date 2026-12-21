/** The public API against the published Python SDK and against the schemas of the API. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as sdk from "../src/index.ts";
import { meFromJson } from "../src/models.ts";
import { meJson, TEST_KEY } from "./helpers.ts";

const read = (name: string) => JSON.parse(readFileSync(name, "utf8"));
const python = read("test/fixtures/python-api.json");
const { schemas } = read("test/fixtures/openapi.json").components;

const camel = (name: string) => name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
const snake = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
const keys = (value: object) => Object.keys(value).map(snake).sort();

/** In Python and not here yet. Empty before the first release. */
const MISSING = {
  exports: ["WaitTimeout", "WebhookSignatureError", "parseWebhook", "verifyWebhook"],
  client: ["stream", "wait"],
};
/** One client class here, and a constant in the style of Node. */
const RENAMED: Record<string, string | null> = { AsyncMailFetch: null, __version__: "VERSION" };
/** Dataclasses are TypeScript interfaces here: nothing to see at run time. */
const TYPES = [
  "Address",
  "Attachment",
  "Code",
  "Delivery",
  "Link",
  "Me",
  "Message",
  "Sender",
  "Usage",
  "Webhook",
  "WebhookCreated",
  "WebhookEvent",
];

test("the same exports", () => {
  const expected = python.exports
    .filter((name: string) => !TYPES.includes(name))
    .map((name: string) => (name in RENAMED ? RENAMED[name] : camel(name)))
    .filter((name: string | null) => name !== null && !MISSING.exports.includes(name));
  assert.deepEqual(Object.keys(sdk).sort(), expected.sort());
});

test("the same methods of the client", () => {
  const ours = Object.getOwnPropertyNames(sdk.MailFetch.prototype).filter(
    (name) => !/^(_|constructor$)/.test(name),
  );
  const theirs = Object.keys(python.methods.client).map(camel);
  assert.deepEqual([...ours, ...MISSING.client].sort(), theirs.sort());
});

test("Me and Usage have the fields of the schema", () => {
  const me = meFromJson(meJson());
  assert.deepEqual(keys(me), Object.keys(schemas.Me.properties).sort());
  assert.deepEqual(keys(me.usage), Object.keys(schemas.Usage.properties).sort());
});

test("VERSION is the version of the package", () => {
  assert.equal(sdk.VERSION, read("package.json").version);
  assert.ok(new sdk.MailFetch({ apiKey: TEST_KEY }));
});
