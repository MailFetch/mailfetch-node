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

/** Decode a successful JSON body with `build`; anything unexpected becomes a MailFetchError. */
export function parseBody<T>(body: Uint8Array, build: (data: Json) => T): T {
  let data: Json;
  try {
    data = JSON.parse(new TextDecoder().decode(body));
  } catch {
    // Without the text of the SyntaxError: it quotes the body, which can hold a secret.
    throw new MailFetchError("Unexpected response from the API (not JSON)");
  }
  try {
    return build(data);
  } catch (error) {
    throw new MailFetchError(`Unexpected response from the API (${(error as Error).message})`.slice(0, 300));
  }
}
