import {
  type ApiRequest,
  type ApiResponse,
  CLOSED_MESSAGE,
  checkBaseUrl,
  checkOptions,
  checkTag,
  DEFAULT_BASE_URL,
  domainsRequest,
  errorFromResponse,
  makeAddress,
  meRequest,
  READ_TIMEOUT,
  resolveApiKey,
  retryDelay,
} from "./core.ts";
import { MailFetchConnectionError, MailFetchError, NotFoundError, RateLimitError } from "./errors.ts";
import { send, sleep } from "./http.ts";
import { domainsFromJson, type Me, meFromJson, parseBody } from "./models.ts";

export interface MailFetchOptions {
  /** Default: the environment variable MAILFETCH_KEY. */
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
}

export interface NewAddressOptions {
  /** Default: the first mail domain of the account. */
  domain?: string | undefined;
}

/**
 * Client of the MailFetch API.
 *
 * ```ts
 * const mf = new MailFetch(); // the apiKey option or the MAILFETCH_KEY environment variable
 * const to = await mf.newAddress("signup");
 * ```
 */
export class MailFetch {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #running = new Map<AbortController, Promise<unknown>>();
  #closed = false;
  #me: Promise<Me> | null = null;
  /** @internal tests replace it */
  _sleep = sleep;

  constructor(options: MailFetchOptions = {}) {
    checkOptions(options, ["apiKey", "baseUrl"]);
    this.#apiKey = resolveApiKey(options.apiKey, process.env.MAILFETCH_KEY);
    this.#baseUrl = checkBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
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

  /** End everything that is still running. Every later call fails with a MailFetchError; twice is fine. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const [operation, promise] of this.#running) {
      // Maybe nobody awaits it any more, because the test failed before that. An unhandled rejection would hide the
      // real error; whoever does await it still gets this one.
      promise.catch(() => {});
      operation.abort(new MailFetchError(CLOSED_MESSAGE));
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `MailFetch(baseUrl=${JSON.stringify(this.#baseUrl)})`;
  }

  /** @internal */
  _checkOpen(): void {
    if (this.#closed) throw new MailFetchError(CLOSED_MESSAGE);
  }

  /**
   * @internal Run `work` with a signal that is aborted by close(). Public methods return this promise itself, not one
   * made from it: see close().
   */
  _operation<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const operation = new AbortController();
    const run = async () => {
      this._checkOpen();
      try {
        return await work(operation.signal);
      } finally {
        this.#running.delete(operation);
      }
    };
    const promise = run();
    if (!this.#closed) this.#running.set(operation, promise);
    return promise;
  }

  /** @internal Send with retries; resolves with a 2xx response. */
  async _call(request: ApiRequest, signal: AbortSignal): Promise<ApiResponse> {
    let mayBeDone = false; // an earlier attempt may have reached the server
    for (let attempt = 1; ; attempt++) {
      let error: MailFetchError;
      try {
        const response = await send(this.#baseUrl, this.#apiKey, request, READ_TIMEOUT, signal);
        const apiError = errorFromResponse(response);
        if (!apiError) return response;
        // A DELETE that was sent again and is now "not found" was done by an earlier attempt.
        if (request.method === "DELETE" && mayBeDone && apiError instanceof NotFoundError) return response;
        error = apiError;
      } catch (caught) {
        if (!(caught instanceof MailFetchConnectionError)) throw caught;
        error = caught;
      }
      const delay = retryDelay(request, attempt, error);
      if (delay === null) throw error;
      if (!(error instanceof RateLimitError)) mayBeDone = true;
      await this._sleep(delay, signal);
    }
  }
}
