/** Against the real API, with real emails: 3 per run. Needs MAILFETCH_KEY and SMOKE_SMTP_* in the environment. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MailFetch, NotFoundError, WaitTimeoutError } from "../../src/index.ts";
import { sendMail, settingsFromEnv } from "./smtp.ts";

const smtp = settingsFromEnv(process.env);
const skip = !process.env.MAILFETCH_KEY || !smtp ? "MAILFETCH_KEY or SMOKE_SMTP_* is not set" : false;

test("two emails to one address: wait, after, and the messages", { skip, timeout: 180_000 }, async (t) => {
  assert.ok(smtp);
  const mf = new MailFetch();
  t.after(() => mf.close());
  const to = await mf.newAddress("node-live", { domain: "pluh.app" });

  await assert.rejects(mf.wait(to, { timeout: 1500 }), WaitTimeoutError);

  const link = "https://pluh.app/verify?token=abc123";
  const first = mf.wait(to, { timeout: 80_000 }); // open before the email is sent
  await sendMail(
    smtp,
    to,
    "Your verification code",
    `<p>Your code is <b>482913</b></p><a href="${link}">Verify</a>`,
  );
  const welcome = await first;
  assert.deepEqual([welcome.to, welcome.subject, welcome.code], [to, "Your verification code", "482913"]);
  assert.equal(welcome.link, link);
  assert.match(welcome.html ?? "", /482913/);

  await sendMail(smtp, to, "Reset your password", "<p>Your code is <b>739154</b></p>");
  const reset = await mf.wait(to, { after: welcome, timeout: 80_000 });
  assert.equal(reset.code, "739154");

  const listed = [];
  for await (const message of mf.messages.list({ to })) listed.push(message);
  assert.deepEqual(
    listed.map((message) => message.id),
    [reset.id, welcome.id],
  );
  assert.equal(listed[0]?.html, null);
  assert.match((await mf.messages.raw(welcome.id)).toString(), /^Subject: Your verification code/m);
  const full = await mf.messages.get(welcome.id, { headers: true });
  assert.deepEqual(full.headers?.subject, ["Your verification code"]);

  await mf.messages.delete(welcome.id);
  await assert.rejects(mf.messages.get(welcome.id), NotFoundError);
  await mf.messages.deleteAll(to);
  await assert.rejects(mf.messages.get(reset.id), NotFoundError);
});

test("one email over a stream", { skip, timeout: 120_000 }, async (t) => {
  assert.ok(smtp);
  const mf = new MailFetch();
  t.after(() => mf.close());
  const to = await mf.newAddress("node-stream", { domain: "pluh.app" });
  const events = await mf.stream({ to, timeout: 80_000 });
  try {
    await sendMail(smtp, to, "Your verification code", "<p>Your code is <b>482913</b></p>");
    const message = await events.nextMessage();
    assert.deepEqual([message.to, message.code, message.html], [to, "482913", null]);
    assert.match((await mf.messages.get(message.id)).html ?? "", /482913/);
  } finally {
    await events.close();
  }
  await mf.messages.deleteAll(to);
});
