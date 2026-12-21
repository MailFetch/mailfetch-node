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
    domains: [...need(data, "domains")],
    limits: { ...limits },
    usage: {
      emailsThisMonth: need(usage, "emails_this_month"),
      emailsToday: need(usage, "emails_today"),
      monthResetsAt: parseTime(need(usage, "month_resets_at")),
    },
  };
}

export function domainsFromJson(data: Json): string[] {
  return [...need(data, "domains")];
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
