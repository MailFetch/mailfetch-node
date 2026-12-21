import type { MailFetch } from "./client.ts";
import {
  attachmentRequest,
  checkLimit,
  checkOptions,
  deleteAllRequest,
  deleteMessageRequest,
  formatSince,
  getMessageRequest,
  listMessagesRequest,
  type MessageFilter,
  pageSize,
  rawRequest,
} from "./core.ts";
import { type Message, messageFromJson, messagePageFromJson, parseBody } from "./models.ts";

export interface ListMessagesOptions extends MessageFilter {
  /** The most messages to return in total, not the page size. Default: all. */
  limit?: number | undefined;
}

export interface GetMessageOptions {
  /** true: also return the email headers. */
  headers?: boolean | undefined;
}

/** `mf.messages` */
export class Messages {
  readonly #client: MailFetch;

  /** @internal */
  constructor(client: MailFetch) {
    this.#client = client;
  }

  /**
   * Iterate (`for await`) over the matching messages, newest first, across all pages.
   *
   * Listed messages have text, html and headers = null: use `get()` for those.
   */
  list(options: ListMessagesOptions = {}): AsyncGenerator<Message, void, undefined> {
    checkOptions(options, ["to", "tag", "domain", "from", "subject", "since", "limit"]);
    const { limit, ...filter } = options;
    checkLimit(limit);
    const since = formatSince(filter.since); // once: the caller can change a Date between two pages
    const request = (returned: number, cursor: string | null) =>
      listMessagesRequest(filter, since, pageSize(limit, returned), cursor);
    return this.#client._paginate(request, limit, messagePageFromJson);
  }

  /** The full message. */
  get(messageId: string, options: GetMessageOptions = {}): Promise<Message> {
    return this.#client._operation(async (signal) => {
      checkOptions(options, ["headers"]);
      const request = getMessageRequest(messageId, options.headers ?? false);
      return parseBody((await this.#client._call(request, signal)).body, messageFromJson);
    });
  }

  /** The original email (.eml). */
  raw(messageId: string): Promise<Buffer> {
    return this.#client._operation(
      async (signal) => (await this.#client._call(rawRequest(messageId), signal)).body,
    );
  }

  /** One attachment, decoded. */
  attachment(messageId: string, attachmentId: string): Promise<Buffer> {
    return this.#client._operation(
      async (signal) => (await this.#client._call(attachmentRequest(messageId, attachmentId), signal)).body,
    );
  }

  delete(messageId: string): Promise<void> {
    return this.#client._operation(async (signal) => {
      await this.#client._call(deleteMessageRequest(messageId), signal);
    });
  }

  /** Delete every message sent to the address `to`. */
  deleteAll(to: string): Promise<void> {
    return this.#client._operation(async (signal) => {
      await this.#client._call(deleteAllRequest(to), signal);
    });
  }
}
