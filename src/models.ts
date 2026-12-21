import { MailFetchError } from "./errors.ts";

export interface Usage {
  readonly emailsThisMonth: number;
  readonly emailsToday: number;
  readonly monthResetsAt: Date;
}

export interface Me {
  readonly plan: string;
  readonly accountCode: string;
  readonly domains: readonly string[];
  /** Every limit by the name the API uses, such as `emails_per_day`. The API may add keys. */
  readonly limits: Readonly<Record<string, number>>;
  readonly usage: Usage;
}

export interface Sender {
  readonly address: string | null;
  readonly name: string | null;
}

export interface Code {
  readonly value: string;
  readonly source: string;
  readonly confidence: string;
}

export interface Link {
  readonly url: string;
  readonly text: string | null;
  readonly kind: string;
  readonly source: string;
}

export interface Attachment {
  readonly id: string;
  readonly filename: string | null;
  readonly contentType: string;
  readonly size: number;
}

/**
 * A received email.
 *
 * Messages from `messages.list()` have `text`, `html` and `headers` = null; `messages.get()` and `wait()` return the
 * full message. `headers` is only set by `get(id, { headers: true })`.
 */
export interface Message {
  readonly id: string;
  readonly to: string;
  readonly routing: string;
  readonly tag: string | null;
  readonly domain: string;
  readonly from: Sender;
  readonly envelopeFrom: string | null;
  readonly subject: string | null;
  readonly receivedAt: Date;
  readonly expiresAt: Date;
  /** Value of `codes[0]`, the best guess, or null. Also a low-confidence one: see `codes` for that. */
  readonly code: string | null;
  /** URL of `links[0]`, the likely action link, or null. */
  readonly link: string | null;
  readonly codes: readonly Code[];
  readonly links: readonly Link[];
  readonly attachments: readonly Attachment[];
  readonly size: number;
  readonly parseFailed: boolean;
  readonly text: string | null;
  readonly html: string | null;
  /** By name in lower case, as the API sends them. */
  readonly headers: Readonly<Record<string, readonly string[]>> | null;
}

/** A claimed address. */
export interface Address {
  readonly id: string;
  readonly address: string;
  readonly local: string;
  readonly domain: string;
  readonly createdAt: Date;
}

export interface Webhook {
  readonly id: string;
  readonly url: string;
  /** An exact address (with @) or an exact tag; null: every message. */
  readonly filterTo: string | null;
  /** false after MailFetch disabled it because deliveries kept failing; see `webhooks.enable()`. */
  readonly active: boolean;
  readonly consecutiveFailures: number;
  readonly failingSince: Date | null;
  readonly createdAt: Date;
}

/** The answer of `webhooks.create()`: the only time the signing secret is shown. Store it now. */
export interface WebhookCreated extends Webhook {
  /**
   * Signing secret (`whsec_…`) for `verifyWebhook`. Not enumerable: console.log and JSON.stringify do not show it, and a
   * spread copy does not have it. Read it as `created.secret`.
   */
  readonly secret: string;
}

/** One event for a webhook, with the result of its latest attempt. */
export interface Delivery {
  readonly id: string;
  readonly webhookId: string;
  readonly event: string;
  readonly test: boolean;
  readonly messageId: string | null;
  /** pending, delivered or failed */
  readonly status: string;
  readonly attempt: number;
  readonly statusCode: number | null;
  readonly error: string | null;
  readonly nextAttemptAt: Date | null;
  readonly deliveredAt: Date | null;
  readonly createdAt: Date;
}

/** A verified webhook request body, from `parseWebhook()`. */
export interface WebhookEvent {
  readonly event: string;
  readonly createdAt: Date;
  /** true for an event sent by `webhooks.test()`; then `data` is a sample message. */
  readonly test: boolean;
  readonly data: Message;
}

/** One page of a list. */
export interface Page<T> {
  readonly items: T[];
  readonly cursor: string | null;
}

// The JSON of the API is checked field by field: a missing one must be an error here, not an undefined in a test.
// biome-ignore lint/suspicious/noExplicitAny: parsed JSON
type Json = any;

function need(data: Json, name: string): Json {
  const value = data[name];
  if (value === undefined) throw new TypeError(`${name} is missing`);
  return value;
}

const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)?$/;

/** A time of the API; one without an offset is UTC. Date alone reads it as local time, and accepts "garbage 1". */
export function parseTime(value: string): Date {
  const match = typeof value === "string" ? TIME.exec(value) : null;
  if (!match) throw new TypeError("not a time");
  const time = new Date(match[2] ? value : `${value}Z`);
  if (Number.isNaN(time.getTime())) throw new TypeError("not a time");
  return time;
}

export function meFromJson(data: Json): Me {
  const usage = need(data, "usage");
  const limits = need(data, "limits");
  if (typeof limits !== "object" || limits === null || Array.isArray(limits)) {
    throw new TypeError("limits is not an object");
  }
  return {
    plan: need(data, "plan"),
    accountCode: need(data, "account_code"),
    domains: domainsFromJson(data),
    limits: { ...limits },
    usage: {
      emailsThisMonth: need(usage, "emails_this_month"),
      emailsToday: need(usage, "emails_today"),
      monthResetsAt: parseTime(need(usage, "month_resets_at")),
    },
  };
}

export function domainsFromJson(data: Json): string[] {
  return listOf(data, "domains", (domain) => domain);
}

function listOf<T>(data: Json, name: string, build: (item: Json) => T): T[] {
  const items = need(data, name);
  if (!Array.isArray(items)) throw new TypeError(`${name} is not a list`);
  return items.map(build);
}

export function messageFromJson(data: Json): Message {
  const sender = need(data, "from");
  const codes = listOf(data, "codes", (code) => ({
    value: need(code, "value"),
    source: need(code, "source"),
    confidence: need(code, "confidence"),
  }));
  const links = listOf(data, "links", (link) => ({
    url: need(link, "url"),
    text: need(link, "text"),
    kind: need(link, "kind"),
    source: need(link, "source"),
  }));
  return {
    id: need(data, "id"),
    to: need(data, "to"),
    routing: need(data, "routing"),
    tag: need(data, "tag"),
    domain: need(data, "domain"),
    from: { address: need(sender, "address"), name: need(sender, "name") },
    envelopeFrom: need(data, "envelope_from"),
    subject: need(data, "subject"),
    receivedAt: parseTime(need(data, "received_at")),
    expiresAt: parseTime(need(data, "expires_at")),
    code: codes[0]?.value ?? null,
    link: links[0]?.url ?? null,
    codes,
    links,
    attachments: listOf(data, "attachments", (attachment) => ({
      id: need(attachment, "id"),
      filename: need(attachment, "filename"),
      contentType: need(attachment, "content_type"),
      size: need(attachment, "size"),
    })),
    size: need(data, "size"),
    parseFailed: need(data, "parse_failed"),
    text: data.text ?? null,
    html: data.html ?? null,
    headers: data.headers ?? null,
  };
}

export function messagePageFromJson(data: Json): Page<Message> {
  return { items: listOf(data, "messages", messageFromJson), cursor: need(data, "next_cursor") };
}

export function addressFromJson(data: Json): Address {
  return {
    id: need(data, "id"),
    address: need(data, "address"),
    local: need(data, "local"),
    domain: need(data, "domain"),
    createdAt: parseTime(need(data, "created_at")),
  };
}

export function addressesFromJson(data: Json): Address[] {
  return listOf(data, "addresses", addressFromJson);
}

function optionalTime(value: string | null): Date | null {
  return value === null ? null : parseTime(value);
}

export function webhookFromJson(data: Json): Webhook {
  return {
    id: need(data, "id"),
    url: need(data, "url"),
    filterTo: need(data, "filter_to"),
    active: need(data, "active"),
    consecutiveFailures: need(data, "consecutive_failures"),
    failingSince: optionalTime(need(data, "failing_since")),
    createdAt: parseTime(need(data, "created_at")),
  };
}

export function webhookCreatedFromJson(data: Json): WebhookCreated {
  const webhook = webhookFromJson(data);
  Object.defineProperty(webhook, "secret", { value: need(data, "secret"), enumerable: false });
  return webhook as WebhookCreated;
}

export function webhooksFromJson(data: Json): Webhook[] {
  return listOf(data, "webhooks", webhookFromJson);
}

export function deliveryFromJson(data: Json): Delivery {
  return {
    id: need(data, "id"),
    webhookId: need(data, "webhook_id"),
    event: need(data, "event"),
    test: need(data, "test"),
    messageId: need(data, "message_id"),
    status: need(data, "status"),
    attempt: need(data, "attempt"),
    statusCode: need(data, "status_code"),
    error: need(data, "error"),
    nextAttemptAt: optionalTime(need(data, "next_attempt_at")),
    deliveredAt: optionalTime(need(data, "delivered_at")),
    createdAt: parseTime(need(data, "created_at")),
  };
}

export function deliveryPageFromJson(data: Json): Page<Delivery> {
  return { items: listOf(data, "deliveries", deliveryFromJson), cursor: need(data, "next_cursor") };
}

export function webhookEventFromJson(data: Json): WebhookEvent {
  const test = data.test ?? false;
  if (typeof test !== "boolean") throw new TypeError("test is not a boolean");
  return {
    event: need(data, "event"),
    createdAt: parseTime(need(data, "created_at")),
    test,
    data: messageFromJson(need(data, "data")),
  };
}

/** The items of a page of messages, not checked yet. */
export function rawMessagePage(data: Json): Page<unknown> {
  return { items: listOf(data, "messages", (item) => item), cursor: need(data, "next_cursor") };
}

/** Decode a successful JSON body with `build`; anything unexpected becomes a MailFetchError. */
export function parseBody<T>(body: Uint8Array, build: (data: Json) => T): T {
  let data: Json;
  try {
    data = JSON.parse(new TextDecoder().decode(body));
  } catch {
    // Without the text of the SyntaxError: it quotes the body, which can hold a secret.
    throw new MailFetchError("Unexpected response from the API (not JSON)");
  }
  return convert(data, build);
}

export function convert<T>(data: Json, build: (data: Json) => T): T {
  try {
    return build(data);
  } catch (error) {
    throw new MailFetchError(`Unexpected response from the API (${(error as Error).message})`.slice(0, 300));
  }
}
