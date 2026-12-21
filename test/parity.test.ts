/** The public API against the published Python SDK and against the schemas of the API. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as sdk from "../src/index.ts";
import {
  addressFromJson,
  deliveryFromJson,
  meFromJson,
  messageFromJson,
  webhookCreatedFromJson,
  webhookFromJson,
} from "../src/models.ts";
import { addressJson, deliveryJson, meJson, messageJson, TEST_KEY, webhookJson } from "./helpers.ts";

const read = (name: string) => JSON.parse(readFileSync(name, "utf8"));
const python = read("test/fixtures/python-api.json");
const { schemas } = read("test/fixtures/openapi.json").components;

const camel = (name: string) => name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
const snake = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
const keys = (value: object) => Object.keys(value).map(snake).sort();

/** In Python and not here yet. Empty before the first release. */
const MISSING = {
  client: ["stream"],
};
/** Intended differences: one client class, a constant in the style of Node, and an error that ends with Error. */
const RENAMED: Record<string, string | null> = {
  AsyncMailFetch: null,
  __version__: "VERSION",
  WaitTimeout: "WaitTimeoutError",
};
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
    .filter((name: string | null) => name !== null);
  assert.deepEqual(Object.keys(sdk).sort(), expected.sort());
});

const mf = new sdk.MailFetch({ apiKey: TEST_KEY });
const publicMethods = (target: object) =>
  Object.getOwnPropertyNames(Object.getPrototypeOf(target)).filter((name) => !/^(_|constructor$)/.test(name));

test("the same methods", () => {
  const theirs = (group: string) => Object.keys(python.methods[group]).map(camel).sort();
  assert.deepEqual([...publicMethods(mf), ...MISSING.client].sort(), theirs("client"));
  for (const group of ["messages", "addresses", "webhooks"] as const) {
    assert.deepEqual(publicMethods(mf[group]).sort(), theirs(group));
  }
});

/** The options a method knows, from the error for an unknown one. */
async function optionsOf(call: (options: object) => unknown): Promise<string[]> {
  try {
    await call({ "?": 1 });
  } catch (error) {
    return (error as Error).message.split("known: ")[1]?.split(", ") ?? [];
  }
  throw new Error("an unknown option was accepted");
}

test("the same options; signal is ours", async () => {
  const theirs = (group: string, method: string, ...more: string[]) =>
    [
      ...python.methods[group][method].keyword.map((name: string) => name.replace(/_$/, "")).map(camel),
      ...more,
    ].sort();
  const calls: [string, string, (options: object) => unknown, ...string[]][] = [
    ["client", "new_address", (options) => mf.newAddress("a", options)],
    ["client", "wait", (options) => mf.wait("a", options), "signal"],
    ["messages", "list", (options) => mf.messages.list(options)],
    ["messages", "get", (options) => mf.messages.get("a", options)],
    ["webhooks", "create", (options) => mf.webhooks.create("a", options)],
    ["webhooks", "deliveries", (options) => mf.webhooks.deliveries("a", options)],
  ];
  for (const [group, method, call, ...more] of calls) {
    assert.deepEqual((await optionsOf(call)).sort(), theirs(group, method, ...more), method);
  }
});

test("Message has the fields of the schemas, and code and link", () => {
  const message = messageFromJson(messageJson());
  const { code: _code, link: _link, ...fields } = message;
  const properties = schemas.MessageFull.properties;
  assert.deepEqual(keys(fields), Object.keys(properties).sort());
  assert.deepEqual(keys(message.from), Object.keys(schemas.Sender.properties).sort());
  assert.deepEqual(keys(message.attachments[0] ?? {}), Object.keys(schemas.AttachmentOut.properties).sort());
  assert.deepEqual(keys(message.codes[0] ?? {}), Object.keys(properties.codes.items.properties).sort());
  assert.deepEqual(keys(message.links[0] ?? {}), Object.keys(properties.links.items.properties).sort());
  const listed = ["text", "html", "headers", ...Object.keys(schemas.MessageItem.properties)];
  assert.deepEqual(keys(fields), listed.sort());
});

test("Me and Usage have the fields of the schema", () => {
  const me = meFromJson(meJson());
  assert.deepEqual(keys(me), Object.keys(schemas.Me.properties).sort());
  assert.deepEqual(keys(me.usage), Object.keys(schemas.Usage.properties).sort());
});

test("Address, Webhook, WebhookCreated and Delivery have the fields of the schemas", () => {
  const properties = (name: string) => Object.keys(schemas[name].properties).sort();
  assert.deepEqual(keys(addressFromJson(addressJson())), properties("AddressOut"));
  assert.deepEqual(keys(webhookFromJson(webhookJson())), properties("WebhookOut"));
  assert.deepEqual(keys(deliveryFromJson(deliveryJson())), properties("DeliveryOut"));
  const created = webhookCreatedFromJson(webhookJson({ secret: "x" }));
  assert.deepEqual(Object.getOwnPropertyNames(created).map(snake).sort(), properties("WebhookCreated"));
});

test("no schema of the API is unknown", () => {
  const models = ["Me", "Usage", "Sender", "AttachmentOut", "AddressOut", "MessageFull", "MessageItem"];
  models.push("WebhookOut", "WebhookCreated", "DeliveryOut", "ErrorDetail", "ErrorBody");
  const lists = ["MessageList", "AddressList", "Domains", "WebhookList", "DeliveryList"];
  assert.deepEqual(Object.keys(schemas).sort(), [...models, ...lists, "ClaimIn", "WebhookIn"].sort());
});

test("VERSION is the version of the package", () => {
  assert.equal(sdk.VERSION, read("package.json").version);
});
