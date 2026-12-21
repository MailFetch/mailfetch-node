/** Webhooks against the real API; sends no email. Needs MAILFETCH_KEY and an account without a webhook. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MailFetch } from "../../src/index.ts";

const URL = "https://example.com/mailfetch-sdk-live-test";
const skip = process.env.MAILFETCH_KEY ? false : "MAILFETCH_KEY is not set";

test("create, list, test, deliveries, delete", { skip, timeout: 60_000 }, async (t) => {
  const mf = new MailFetch();
  t.after(() => mf.close());
  if ((await mf.webhooks.list()).length > 0) {
    t.skip("the account already has a webhook");
    return;
  }
  // An address of this run: it marks the webhook as ours, and no email matches it.
  const filterTo = await mf.newAddress("node-webhook", { domain: "pluh.app" });
  let id: string | undefined; // stays unknown when create() is cut off
  const ours = async (client: MailFetch) =>
    (await client.webhooks.list()).filter(
      (webhook) => webhook.id === id || (webhook.url === URL && webhook.filterTo === filterTo),
    );
  try {
    const created = await mf.webhooks.create(URL, { filterTo });
    id = created.id;
    // Not assert.match: a failure would print the secret.
    assert.ok(created.secret.startsWith("whsec_"), "the secret does not start with whsec_");
    assert.deepEqual([created.url, created.filterTo, created.active], [URL, filterTo, true]);
    assert.deepEqual(
      (await ours(mf)).map((webhook) => webhook.id),
      [created.id],
    );

    const sent = await mf.webhooks.test(created.id);
    assert.deepEqual([sent.webhookId, sent.test], [created.id, true]);
    const deliveries = [];
    for await (const delivery of mf.webhooks.deliveries(created.id)) deliveries.push(delivery.id);
    assert.ok(deliveries.includes(sent.id), "the test delivery is not listed"); // its result does not matter
  } finally {
    // With a client of its own: after a timeout of the test, `mf` is closed already.
    const cleaner = new MailFetch();
    try {
      for (const webhook of await ours(cleaner)) await cleaner.webhooks.delete(webhook.id);
      assert.deepEqual(await ours(cleaner), []);
    } finally {
      await cleaner.close();
    }
  }
});
