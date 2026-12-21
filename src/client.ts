import { Addresses } from "./addresses.ts";
import {
  type ApiRequest,
  type ApiResponse,
  CLOSED_MESSAGE,
  checkBaseUrl,
  checkOptions,
  checkTag,
  checkTimeout,
  DEFAULT_BASE_URL,
  domainsRequest,
  errorFromResponse,
  makeAddress,
  meRequest,
  READ_TIMEOUT,
  resolveApiKey,
  retryDelay,
  WAIT_READ_MARGIN,
  waitRequest,
  waitRetryDelay,
  waitSeconds,
  waitSince,
  waitTimeoutError,
} from "./core.ts";
import {
  type APIError,
  MailFetchConnectionError,
  MailFetchError,
  NotFoundError,
  RateLimitError,
} from "./errors.ts";
import { type Account, type OpenAnswer, open, Pool, send, sleep } from "./http.ts";
import { Messages } from "./messages.ts";
import {
  domainsFromJson,
  type Me,
  type Message,
  meFromJson,
  messageFromJson,
  type Page,
  parseBody,
} from "./models.ts";
import { Stream, type StreamOptions } from "./stream.ts";
import { now } from "./time.ts";
import { Webhooks } from "./webhooks.ts";

export interface MailFetchOptions {
  /** Default: the environment variable MAILFETCH_KEY. */
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
}

export interface NewAddressOptions {
  /** Default: the first mail domain of the account. */
  domain?: string | undefined;
}

export interface WaitOptions {
  /** Only emails received after this message: pass the previous one when an address is used more than once. */
  after?: Message | undefined;
  /** Only emails received at this time or later. Not together with `after`. */
  since?: Date | undefined;
  /** Milliseconds in total, also more than 60 000. Default: 30 000. */
  timeout?: number | undefined;
  /** Only emails with this text in the address or name of the sender; the case of letters does not matter. */
  from?: string | undefined;
  /** Only emails with this text in the subject; the case of letters does not matter. */
  subject?: string | undefined;
  /** Ends the wait at once: the promise rejects with the reason of the signal. */
  signal?: AbortSignal | undefined;
}

/**
 * Client of the MailFetch API.
 *
 * ```ts
 * const mf = new MailFetch(); // the apiKey option or the MAILFETCH_KEY environment variable
 * const to = await mf.newAddress("signup");
 * // ... your app sends the email
 * const msg = await mf.wait(to, { timeout: 60_000 });
 * ```
 */
export class MailFetch {
  readonly messages: Messages = new Messages(this);
  readonly addresses: Addresses = new Addresses(this);
  readonly webhooks: Webhooks = new Webhooks(this);
  readonly #account: Account;
  readonly #pool = new Pool();
  readonly #running = new Map<AbortController, Promise<unknown>>();
  #closed = false;
  #me: Promise<Me> | null = null;
  /** @internal The open ones. */
  readonly _streams = new Set<Stream>();
  /** @internal tests replace it */
  _sleep = sleep;
  /** @internal tests replace it */
  _now = now;

  constructor(options: MailFetchOptions = {}) {
    checkOptions(options, ["apiKey", "baseUrl"]);
    this.#account = {
      apiKey: resolveApiKey(options.apiKey, process.env.MAILFETCH_KEY),
      baseUrl: checkBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL),
    };
  }

  /** Plan, account code, mail domains, limits and usage. Always asks the API. */
  me(): Promise<Me> {
    return this._operation(async (signal) =>
      parseBody((await this._call(meRequest, signal)).body, meFromJson),
    );
  }

  /** The mail domains of the account, sorted by name. */
  domains(): Promise<string[]> {
    return this._operation(async (signal) =>
      parseBody((await this._call(domainsRequest, signal)).body, domainsFromJson),
    );
  }

  /**
   * A new tagged address `<tag>-<8 random>.<account code>@<domain>`. It needs no API call to exist.
   *
   * The account is read once and cached, also when several calls run at the same time. Rejects with a TypeError for
   * an invalid tag (before any request) or a domain the account does not have.
   */
  newAddress(tag = "test", options: NewAddressOptions = {}): Promise<string> {
    return this._operation(async () => {
      checkTag(tag);
      checkOptions(options, ["domain"]);
      if (!this.#me) {
        this.#me = this.me();
        this.#me.catch(() => {
          this.#me = null; // a failure is not cached
        });
      }
      return makeAddress(tag, await this.#me, options.domain);
    });
  }

  /**
   * Wait for an email to `to` and return it in full (the newest, if several match).
   *
   * Without `after` and `since` the API looks at emails from 120 s before each request. For an address used more than
   * once, pass `after` (or `since`), so that the previous email is not returned again. Rejects with a
   * WaitTimeoutError when nothing arrives in time. A cut connection or a short server error is retried until then.
   */
  wait(to: string, options: WaitOptions = {}): Promise<Message> {
    return this._operation(async (signal) => {
      checkOptions(options, ["after", "since", "timeout", "from", "subject", "signal"]);
      const { from, subject } = options;
      const timeout = options.timeout ?? 30_000;
      const since = waitSince(options.after, options.since);
      checkTimeout(timeout);
      const deadline = this._now() + timeout;
      let last: MailFetchError | null = null;
      for (;;) {
        const seconds = waitSeconds(deadline - this._now());
        if (seconds === 0) throw waitTimeoutError(to, timeout, last);
        const request = waitRequest(to, since, seconds, from, subject);
        const result = await this.#attempt(null, request, seconds * 1000 + WAIT_READ_MARGIN, signal);
        if (!(result instanceof MailFetchError)) {
          if (result.status === 200) return parseBody(result.body, messageFromJson);
          last = null; // 204: nothing yet
          continue;
        }
        const delay = waitRetryDelay(result, deadline - this._now());
        if (delay === null) throw result;
        last = result;
        await this._sleep(delay, signal);
      }
    }, options?.signal);
  }

  /**
   * New messages as they arrive, over one open connection. Resolves when it is connected: an email sent from then on is
   * not missed. Always close it:
   *
   * ```ts
   * const events = await mf.stream({ to });
   * try {
   *   // ... your app sends the email
   *   const msg = await events.nextMessage();
   * } finally {
   *   await events.close();
   * }
   * ```
   *
   * Or `await using events = await mf.stream({ to })`. Messages have no text, html or headers.
   */
  stream(options: StreamOptions = {}): Promise<Stream> {
    return this._operation(async () => {
      checkOptions(options, ["to", "tag", "timeout", "signal"]);
      const stream = new Stream(this, options);
      try {
        await stream._connect(); // the first connection: any error is thrown at once
        return stream;
      } catch (error) {
        await stream.close();
        throw error;
      }
    }, options?.signal);
  }

  /** End everything that is still running. Every later call fails with a MailFetchError; twice is fine. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const [operation, promise] of this.#running) {
      ignoreUnhandled(promise);
      operation.abort(new MailFetchError(CLOSED_MESSAGE));
    }
    for (const stream of this._streams) stream._end(new MailFetchError(CLOSED_MESSAGE));
    this.#pool.destroy();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `MailFetch(baseUrl=${JSON.stringify(this.#account.baseUrl)})`;
  }

  /** @internal */
  _checkOpen(): void {
    if (this.#closed) throw new MailFetchError(CLOSED_MESSAGE);
  }

  /**
   * @internal Run `work` with a signal that is aborted by close(). Public methods return this promise itself, not one
   * made from it: see close(). `userSignal` is linked only while the work runs.
   */
  _operation<T>(work: (signal: AbortSignal) => Promise<T>, userSignal?: AbortSignal | null): Promise<T> {
    const operation = new AbortController();
    let ended = false;
    const onAbort = () => {
      ignoreUnhandled(promise);
      operation.abort(userSignal?.reason);
    };
    const run = async () => {
      try {
        this._checkOpen();
        checkSignal(userSignal);
        userSignal?.throwIfAborted();
        userSignal?.addEventListener("abort", onAbort);
        return await work(operation.signal);
      } finally {
        ended = true;
        userSignal?.removeEventListener?.("abort", onAbort);
        this.#running.delete(operation);
      }
    };
    const promise = run();
    if (!ended) this.#running.set(operation, promise); // it can end before the first await
    return promise;
  }

  /** Send once: a 2xx response, or the error to retry or throw. Rejects only for what no retry can change. */
  async #attempt(
    pool: Pool | null,
    request: ApiRequest,
    readTimeout: number,
    signal: AbortSignal,
  ): Promise<ApiResponse | APIError | MailFetchConnectionError> {
    try {
      const response = await send(this.#account, pool, request, readTimeout, signal);
      return errorFromResponse(response) ?? response;
    } catch (error) {
      if (error instanceof MailFetchConnectionError) return error;
      throw error;
    }
  }

  /** @internal Send with retries; resolves with a 2xx response. */
  async _call(
    request: ApiRequest,
    signal: AbortSignal,
    // A request that is never sent again gets no second chance, so not a kept connection that may be dead.
    pool: Pool | null = request.resend === false ? null : this.#pool,
  ): Promise<ApiResponse> {
    let mayBeDone = false; // an earlier attempt may have reached the server
    for (let attempt = 1; ; attempt++) {
      const result = await this.#attempt(pool, request, READ_TIMEOUT, signal);
      if (!(result instanceof MailFetchError)) return result;
      // A DELETE that was sent again and is now "not found" was done by an earlier attempt.
      if (request.method === "DELETE" && mayBeDone && result instanceof NotFoundError) {
        return { status: 204, headers: {}, body: Buffer.alloc(0) };
      }
      const delay = retryDelay(request, attempt, result);
      if (delay === null) throw result;
      if (!(result instanceof RateLimitError)) mayBeDone = true;
      if (result instanceof MailFetchConnectionError) pool = null; // the kept connections may be dead too
      await this._sleep(delay, signal);
    }
  }

  /** @internal Send once over a new connection and wait only for the headers. */
  _open(request: ApiRequest, signal: AbortSignal): Promise<OpenAnswer> {
    return open(this.#account, null, request, signal);
  }

  /** @internal The items of all pages, at most `limit`. Builds the first request now, so that bad arguments throw. */
  _paginate<T>(
    request: (returned: number, cursor: string | null) => ApiRequest,
    limit: number | null | undefined,
    parsePage: (data: unknown) => Page<T>,
  ): AsyncGenerator<T, void, undefined> {
    this._checkOpen();
    const pages = this.#pages(request(0, null), request, limit ?? Number.POSITIVE_INFINITY, parsePage);
    const next = pages.next.bind(pages);
    pages.next = () => this._operation(() => next()); // so that close() knows the promise the caller has
    return pages;
  }

  async *#pages<T>(
    first: ApiRequest,
    request: (returned: number, cursor: string | null) => ApiRequest,
    limit: number,
    parsePage: (data: unknown) => Page<T>,
  ): AsyncGenerator<T, void, undefined> {
    let returned = 0;
    let next: ApiRequest | null = first;
    while (next) {
      const current: ApiRequest = next;
      const { items, cursor } = await this._operation(async (signal) =>
        parseBody((await this._call(current, signal)).body, parsePage),
      );
      for (const item of items) {
        yield item;
        returned++;
        if (returned >= limit) return;
      }
      next = cursor === null ? null : request(returned, cursor);
    }
  }
}

function checkSignal(signal: AbortSignal | null | undefined): void {
  if (signal !== undefined && signal !== null && typeof signal.throwIfAborted !== "function") {
    throw new TypeError("signal must be an AbortSignal");
  }
}

/**
 * For a promise that we end on request. Maybe nobody awaits it any more, because the test failed before that: an
 * unhandled rejection would hide the real error. Whoever does await it still gets the rejection.
 */
function ignoreUnhandled(promise: Promise<unknown>): void {
  promise.catch(() => {});
}
