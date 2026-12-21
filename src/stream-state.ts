/** What a stream remembers across reconnects, and its rules. No I/O: the stream passes in the time. */
import { type ApiRequest, listMessagesRequest, pageSize, streamRequest } from "./core.ts";
import {
  APIError,
  MailFetchConnectionError,
  type MailFetchError,
  RateLimitError,
  WaitTimeoutError,
} from "./errors.ts";
import type { Message } from "./models.ts";

/** Milliseconds. An object, so that the tests can make them short. */
export const STREAM_TIMES = {
  silence: 40_000, // a ping comes every 15 s: 40 s without any byte is a dead connection
  firstLine: 10_000, // after the 200, the first line ("retry:") must arrive within this
  reconnectFor: 60_000, // reconnecting without success for this long ends the stream
};
const DEFAULT_RETRY = 3000; // ms before a reconnect, until the server sends "retry:"
const RATE_LIMIT_DELAYS = [1000, 2000, 4000]; // 429 on a reconnect: the old place may still be taken
const SEEN_LIMIT = 1000; // ids remembered to drop duplicates; the oldest is forgotten first
const FATAL_STATUSES = [401, 403, 404, 422];

export class StreamState {
  readonly to: string | undefined;
  readonly tag: string | undefined;
  retry = DEFAULT_RETRY;
  /** Set when a reconnect starts before any message was handled; cleared only by a finished gap fill. */
  gapPending = false;
  #lastId: string | null = null;
  /** The server's Date of the first connection minus 1 s; null without a Date header (then no gap fill). */
  #since: Date | null = null;
  #opened = false;
  #outageStarted: number | null = null;
  #rateLimited = 0;
  readonly #seen = new Set<string>(); // in the order of insertion

  constructor(to: string | undefined, tag: string | undefined) {
    this.to = to;
    this.tag = tag;
  }

  request(): ApiRequest {
    return streamRequest(this.to, this.tag, this.#lastId);
  }

  /** The connection is open and sent its first line. */
  onOpen(date: string | undefined): void {
    if (!this.#opened) {
      this.#opened = true;
      const started = serverTime(date);
      this.#since = started === null ? null : new Date(started - 1000);
    }
    this.#outageStarted = null;
    this.#rateLimited = 0;
  }

  /** Before any message was handled, Last-Event-ID cannot help: the list must be read once connected again. */
  beginReconnect(): void {
    if (this.#lastId === null && this.#since !== null) this.gapPending = true;
  }

  gapRequest(cursor: string | null): ApiRequest {
    const { to, tag } = this;
    return listMessagesRequest({ to, tag }, this.#since?.toISOString(), pageSize(null, 0), cursor);
  }

  /** true for a message not seen before; it becomes the last handled one. */
  accept(message: Message, eventId: string | null = null): boolean {
    if (this.#seen.has(message.id)) return false;
    this.#seen.add(message.id);
    if (this.#seen.size > SEEN_LIMIT) {
      for (const oldest of this.#seen) {
        this.#seen.delete(oldest);
        break;
      }
    }
    this.#lastId = eventId || message.id;
    return true;
  }

  /** An event that cannot be read was reported: the server need not send it again. */
  skip(eventId: string | null): void {
    if (eventId) this.#lastId = eventId;
  }

  /**
   * Milliseconds before the next reconnect after `error`, or null: the stream ends (see `gaveUp`). `tried`: this call of
   * nextMessage() has already made an attempt. Without one it does not give up: the outage may be long over.
   */
  reconnectDelay(error: MailFetchError, now: number, tried = true): number | null {
    if (error instanceof RateLimitError) return RATE_LIMIT_DELAYS[this.#rateLimited++] ?? null;
    if (isFatal(error)) return null;
    this.#outageStarted ??= now;
    return tried && now - this.#outageStarted >= STREAM_TIMES.reconnectFor ? null : this.retry;
  }

  /** The error that ends the stream after `error`: itself, or a connection error when the time was up. */
  gaveUp(error: MailFetchError): MailFetchError {
    if (error instanceof RateLimitError || isFatal(error)) return error;
    const seconds = STREAM_TIMES.reconnectFor / 1000;
    const text = `The stream could not reconnect for ${seconds} seconds; last error: ${error.message}`;
    return new MailFetchConnectionError(text, { cause: error });
  }

  timeoutError(timeout: number, last: MailFetchError | null): WaitTimeoutError {
    const target = this.to ?? (this.tag ? `tag ${this.tag}` : "the account");
    const text = `No new email to ${target} on the stream within ${timeout / 1000} seconds`;
    const to = this.to ?? this.tag ?? "";
    if (!last) return new WaitTimeoutError(text, to, timeout);
    return new WaitTimeoutError(`${text}; last error: ${last.message}`, to, timeout, { cause: last });
  }
}

function isFatal(error: MailFetchError): boolean {
  return error instanceof APIError && (FATAL_STATUSES.includes(error.status) || !error.retryable);
}

/** The time of an HTTP Date header, or null. Date.parse alone accepts almost anything. */
function serverTime(date: string | undefined): number | null {
  if (!date || !/^[A-Z][a-z]{2}, \d\d [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d GMT$/.test(date)) return null;
  const time = Date.parse(date);
  return Number.isNaN(time) ? null : time;
}

/** Oldest first, by receivedAt, then id. */
export function inReceivedOrder(messages: readonly Message[]): Message[] {
  return messages.toSorted(
    (a, b) => a.receivedAt.getTime() - b.receivedAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}
