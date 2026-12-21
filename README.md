# mailfetch

The official Node.js SDK for [MailFetch](https://mailfetch.dev), an email testing API: give your app a fresh address,
let it send the email, and read the code or the link from it in your test.

```bash
npm install --save-dev mailfetch
```

Node.js 22 or newer, no dependencies. `import` and `require` both work.

With TypeScript, also `npm install --save-dev @types/node`, and in TypeScript 6 or newer `"types": ["node"]` in the
`compilerOptions`.

## The API key

Create a key in the [dashboard](https://app.mailfetch.dev). The SDK reads it from the environment variable
`MAILFETCH_KEY`, or you pass it as `new MailFetch({ apiKey })`. Keep it out of your code and your repository.
Without a key, `new MailFetch()` throws a `MailFetchError`.

```bash
export MAILFETCH_KEY="<your key>"
```

## Quickstart

Save this as `signup.mjs` (or any `.js` file when your `package.json` has `"type": "module"`), and put your own call in
place of `signUp()`:

```ts
import { MailFetch } from "mailfetch";

const mf = new MailFetch();
const to = await mf.newAddress("signup"); // for example signup-x7k2m9qa.kd34@pluh.app
await signUp(to); // your app sends the email
const msg = await mf.wait(to, { timeout: 60_000 }); // WaitTimeoutError if nothing arrives within 60 s
console.log(msg.subject, msg.code, msg.link);
await mf.close();
```

**Every duration is in milliseconds**, the ones you pass and the ones you get.

An address needs no set-up: any tag before your account code receives mail. `newAddress()` uses the first mail domain of
your account, so your addresses can end differently from the `kd34@pluh.app` in these examples.

`msg.code` is the best guess of a verification code (`codes[0]`, also when its confidence is low; see `msg.codes`),
`msg.link` the likely action link (`links[0]`). Both are `null` when the email has none.

If no email comes before the timeout, `wait()` rejects with a `WaitTimeoutError` that names the address and the time.
A cut connection or a short server error on the way is retried until the timeout.

## Set the timeout of the test, too

`wait()` waits 30 seconds unless you pass a `timeout`. Playwright stops a whole test after 30 seconds, Jest and Vitest
after 5. If the test runner stops first, you do not see the `WaitTimeoutError`. So give the test more time than the wait.

### Playwright

```ts
import { expect, test } from "@playwright/test";
import { MailFetch } from "mailfetch";

const mf = new MailFetch();
test.afterAll(() => mf.close());

test("sign-up sends a link that works", async ({ page }) => {
  test.setTimeout(90_000); // longer than the wait below
  const to = await mf.newAddress("signup");
  await page.goto("http://localhost:3000/sign-up");
  await page.fill("input[name=email]", to);
  await page.click("button[type=submit]");

  const msg = await mf.wait(to, { timeout: 60_000 });
  expect(msg.link).not.toBeNull();
  await page.goto(msg.link!); // null when the email has no link: checked above
});
```

### Jest and Vitest

The time limit is the last argument of `test()`:

```ts
import { MailFetch } from "mailfetch";

const mf = new MailFetch();
afterAll(() => mf.close());

test("sign-up sends a code", async () => {
  const to = await mf.newAddress("signup");
  await signUp(to);
  const msg = await mf.wait(to, { timeout: 60_000 });
  expect(msg.code).toMatch(/^\d{6}$/);
}, 90_000);
```

Vitest also needs `import { afterAll, expect, test } from "vitest";`. In a Jest project without Babel or TypeScript, write
`const { MailFetch } = require("mailfetch");` in place of the import.

Fake timers do not stop the SDK: it keeps the real ones.

## One address, two emails

`wait()` returns the newest matching email received in the last two minutes, so a second `wait()` on the same address
could return the first email again. Pass the previous message as `after`:

```ts
const to = await mf.newAddress("reset");
await signUp(to);
const welcome = await mf.wait(to, { timeout: 60_000 });

await requestPasswordReset(to);
const reset = await mf.wait(to, { after: welcome, timeout: 60_000 }); // only emails received after the first one
```

`since` (a `Date`) does the same with a time of your choice; `from` and `subject` keep only the
emails with this text somewhere in the sender or the subject; upper and lower case are the same.

## Following new emails with a stream

Open the stream, let the app send, take the next message. Two emails are two calls of `nextMessage()`:

```ts
const events = await mf.stream({ to }); // connected: an email sent from here on is not missed
try {
  await signUp(to);
  const welcome = await events.nextMessage(); // WaitTimeoutError after 60 s without a new email
  await requestPasswordReset(to);
  const reset = await events.nextMessage();
} finally {
  await events.close();
}
```

With `await using` the stream closes by itself at the end of the block (Node.js 24, or TypeScript 5.2 and newer):

```ts
await using events = await mf.stream({ to, timeout: 30_000 }); // timeout: null waits without a limit
await signUp(to);
const msg = await events.nextMessage();
```

Several emails: loop, and end the loop on your own condition. After 60 s without a new email the loop throws a
`WaitTimeoutError`.

```ts
const digests = await mf.stream({ tag: "digest" }); // emails to digest.kd34@pluh.app
await sendDigests(); // your app sends three emails
const received = [];
for await (const msg of digests) {
  received.push(msg); // reconnects by itself after a cut connection
  if (received.length === 3) break;
}
```

A `tag` must match exactly. `newAddress("digest")` adds a random part to the tag, so for such an address pass `to`.

**Leaving a `for await` loop closes the stream**, also with `break` and `return`. To take one email now and another
later, call `nextMessage()` instead of using a loop.
(The Python SDK keeps its stream open until the end of the `with` block.) `mf.close()` closes every open stream.

Messages from a stream or from `mf.messages.list()` have no `text` and `html`; `mf.messages.get(msg.id)` returns the full
message.

## Messages

```ts
for await (const item of mf.messages.list({ to, limit: 10 })) {
  const msg = await mf.messages.get(item.id);
  console.log(msg.receivedAt, msg.subject, msg.text);
  for (const { id, filename } of msg.attachments) {
    const content = await mf.messages.attachment(msg.id, id); // a Buffer
    console.log(filename, content.length);
  }
}
await mf.messages.deleteAll(to);
```

`mf.messages.raw(id)` returns the raw email. `mf.addresses` claims, lists and releases addresses without your account
code; `mf.me()` returns your plan, limits and usage.

## Cancelling

`wait()` and `stream()` accept an `AbortSignal`. They then reject with the reason of the signal. `mf.close()` ends
everything that is still running.

```ts
const msg = await mf.wait(to, { signal: AbortSignal.timeout(20_000) });
```

## Webhooks

Create a webhook once and keep its secret: it is shown only in this answer.

```ts
const { id, secret } = await mf.webhooks.create("https://example.com/mailfetch-webhook", {
  filterTo: "signup", // an exact tag, here signup.kd34@pluh.app, or a full address; default: every email
});
// whsec_...: store it in your settings now
```

`console.log`, `JSON.stringify` and a copy like `{ ...created }` leave the secret out, so read `created.secret` itself.

Check every request before you trust it. `parseWebhook` verifies the `MailFetch-Signature` header and returns the event;
a wrong or old signature throws a `WebhookSignatureError`. It needs **the raw body**, as bytes, exactly as it arrived: not
the object that a JSON parser made of it. With Express, use `express.raw()` with this `type` for the route, before any
`express.json()`:

```ts
import express from "express";
import { parseWebhook, WebhookSignatureError } from "mailfetch";

const app = express();
const secret = process.env.MAILFETCH_WEBHOOK_SECRET!;

app.post("/mailfetch-webhook", express.raw({ type: "application/json" }), (request, response) => {
  try {
    const event = parseWebhook(request.body, request.headers["mailfetch-signature"], secret);
    console.log(event.data.to, event.data.code, event.test);
    response.sendStatus(204);
  } catch (error) {
    if (!(error instanceof WebhookSignatureError)) throw error;
    response.sendStatus(401);
  }
});
```

Where you get a web `Request`, the raw body is `new Uint8Array(await request.arrayBuffer())` and the signature
`request.headers.get("mailfetch-signature")`.

`verifyWebhook(body, signature, secret)` returns only `true` or `false`. The same delivery can arrive more than once: the
header `MailFetch-Delivery` is the same on every attempt.

## Errors

Every error of the API or the network is a `MailFetchError`. A wrong argument is a `TypeError`, and a call that your
`AbortSignal` ended rejects with the reason of the signal.

| Error                      | When                                                          |
| -------------------------- | ------------------------------------------------------------- |
| `AuthenticationError`      | 401: the API key is wrong or revoked                          |
| `LimitReachedError`        | 402: no more claimed addresses or webhooks on your plan       |
| `PermissionDeniedError`    | 403: the account is suspended                                 |
| `NotFoundError`            | 404: no such message, address, attachment or webhook          |
| `ConflictError`            | 409: the address is held by another account                   |
| `ValidationError`          | 422: a parameter is not valid; the message names it           |
| `RateLimitError`           | 429: too many requests; `retryAfterMs` says how long to wait  |
| `APIError`                 | any other answer of the API; the base class of the ones above |
| `MailFetchConnectionError` | the API could not be reached, or the connection was cut       |
| `WaitTimeoutError`         | no email before the timeout of `wait()` or of the stream      |
| `WebhookSignatureError`    | the signature of a webhook request is wrong or too old        |

The SDK makes at most three attempts. After a 429 it waits as long as the API asks, up to 60 seconds. After a cut
connection or a server error it sends a request again only when that is safe: reading, deleting, claiming an address,
enabling a webhook and sending a test event, but not creating a webhook or retrying a delivery.

## Proxies

The SDK uses the proxy in `HTTPS_PROXY`, except for the hosts in `NO_PROXY`. (`HTTP_PROXY` is for a `baseUrl` with
`http:`.) The names also work in lower case. `ALL_PROXY` and the proxy settings of Windows and macOS are not read.

## Limits

On the Free plan an account receives 100 emails a day and 1,000 a month, makes 5 requests per second, and has one webhook
and two open streams. Messages are kept for 3 days. See [Limits](https://mailfetch.dev/docs/limits) for all plans, and
the [API docs](https://mailfetch.dev/docs) for every endpoint.

## Help

Questions and bugs: [GitHub issues](https://github.com/MailFetch/mailfetch-node/issues) or support@mailfetch.dev.
Never post your API key or webhook secret.

MIT License.
