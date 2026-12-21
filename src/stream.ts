import type { MailFetch } from "./client.ts";
import { checkTimeout, connectionError, errorFromResponse } from "./core.ts";
import { APIError, MailFetchConnectionError, MailFetchError } from "./errors.ts";
import { type OpenAnswer, within } from "./http.ts";
import { convert, type Message, messageFromJson, parseBody, rawMessagePage } from "./models.ts";
import { SseParser } from "./sse.ts";
import { inReceivedOrder, STREAM_TIMES, StreamState } from "./stream-state.ts";
import { now } from "./time.ts";

export interface StreamOptions {
  /** Only messages sent to this exact address. */
  to?: string | undefined;
  /** Only messages with this exact tag. */
  tag?: string | undefined;
  /** The longest wait for the next message in ms, counted from each call; null: no limit. Default: 60 000. */
  timeout?: number | null | undefined;
  /** Ends the stream at any time: the connection is closed and calls reject with the reason of the signal. */
  signal?: AbortSignal | undefined;
}

/** One HTTP connection of a stream. */
interface Connection {
  readonly abort: AbortController;
  readonly answer: OpenAnswer;
  readonly chunks: AsyncIterator<Uint8Array>;
  readonly parser: SseParser;
  /** The read that is running. It survives a timeout of nextMessage(): its chunk can hold an email. */
  read: Promise<IteratorResult<Uint8Array>> | null;
  readStarted: number;
}

/**
 * New messages as they arrive, from `mf.stream()`. Close it when you are done: with `await events.close()` in a
 * `finally`, with `await using`, by leaving a `for await` loop, or with `mf.close()`.
 *
 * It reconnects by itself after a cut, without losing or repeating messages.
 */
export class Stream implements AsyncIterable<Message, void, undefined> {
  readonly #client: MailFetch;
  readonly #state: StreamState;
  readonly #timeout: number | null;
  readonly #userSignal: AbortSignal | null;
  /** Aborted when the stream ends; the reason is the error of every later call. */
  readonly #life = new AbortController();
  #connection: Connection | null = null;
  /** Why the connection was lost: a reconnect is due. */
  #cut: MailFetchError | null = null;
  #queue: Message[] = [];
  /** The error for a message that cannot be read: thrown once, after the messages that came with it. */
  #badEvent: MailFetchError | null = null;
  /** The promise of the running nextMessage(). */
  #waiting: Promise<unknown> | null = null;
  /** The running nextMessage() has already tried to reconnect. */
  #tried = false;

  /** @internal use `mf.stream()` */
  constructor(client: MailFetch, options: StreamOptions) {
    const { to, tag, timeout = 60_000, signal } = options;
    for (const [name, value] of Object.entries({ to, tag })) {
      if (value !== undefined && value !== null && (typeof value !== "string" || !value)) {
        throw new TypeError(`${name} must be a non-empty string`);
      }
    }
    if (timeout !== null) checkTimeout(timeout);
    this.#client = client;
    this.#state = new StreamState(to ?? undefined, tag ?? undefined);
    this.#timeout = timeout;
    this.#userSignal = signal ?? null;
    this.#userSignal?.addEventListener("abort", this.#onAbort);
    client._streams.add(this);
  }

  /**
   * The next message. Rejects with a WaitTimeoutError when none came within the `timeout` of the stream; the stream can
   * still be used after that. While reconnecting, the timeout can be exceeded by the time of one connection attempt.
   * Only one call at a time.
   */
  nextMessage(): Promise<Message> {
    if (this.#waiting) {
      return Promise.reject(
        new MailFetchError("nextMessage() is already waiting: await it before the next call"),
      );
    }
    const promise = this.#client._operation(async () => {
      try {
        return await this.#next();
      } finally {
        this.#waiting = null;
      }
    });
    // A closed client rejects without running #next(), so without the clean-up above.
    if (!this.#life.signal.aborted) this.#waiting = promise;
    return promise;
  }

  /** `for await`: leaving the loop in any way closes the stream. */
  [Symbol.asyncIterator](): AsyncIterator<Message, void, undefined> {
    return {
      next: () => {
        // Refused, because another call is waiting: the stream is still in use there, so it stays open.
        if (this.#waiting) return this.nextMessage() as Promise<never>;
        const promise = this.nextMessage().then(
          (value) => ({ done: false as const, value }),
          async (error) => {
            await this.close(); // the loop ends here, and does not call return() after an error
            throw error;
          },
        );
        if (this.#waiting) this.#waiting = promise;
        return promise;
      },
      return: async () => {
        await this.close();
        return { done: true, value: undefined };
      },
    };
  }

  /** Close the connection. A running nextMessage() ends at once; twice is fine. */
  async close(): Promise<void> {
    this._end(new MailFetchError("the stream is closed"));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    const { to, tag } = this.#state;
    const filter = JSON.stringify({ to, tag });
    return `Stream(${filter}, ${this.#life.signal.aborted ? "closed" : "open"})`;
  }

  // ---------------------------------------------------------------- inside

  /** @internal The only way a stream ends; the first reason stays. */
  _end(reason: unknown): void {
    if (this.#life.signal.aborted) return;
    this.#waiting?.catch(() => {}); // see close() of the client
    this.#userSignal?.removeEventListener("abort", this.#onAbort);
    this.#client._streams.delete(this);
    this.#life.abort(reason);
    this.#disconnect();
  }

  readonly #onAbort = () => this._end(this.#userSignal?.reason);

  async #next(): Promise<Message> {
    this.#life.signal.throwIfAborted();
    this.#tried = false;
    const deadline = this.#timeout === null ? null : now() + this.#timeout;
    for (;;) {
      // Messages wait while a gap fill is due: they are returned in order once the list was read.
      if (!this.#state.gapPending) {
        const message = this.#queue.shift();
        if (message) return message;
        const bad = this.#badEvent;
        this.#badEvent = null;
        if (bad) throw bad;
      }
      if (!this.#connection) await this.#reconnect(deadline);
      else if (this.#state.gapPending) await this.#orCut(() => this.#fillGap(deadline));
      else await this.#read(this.#connection, deadline);
      this.#life.signal.throwIfAborted();
    }
  }

  /** @internal Open a connection and wait for its first line; reject if that fails. */
  async _connect(): Promise<void> {
    const life = this.#life.signal;
    const request = this.#state.request();
    const abort = new AbortController();
    const onEnd = () => abort.abort();
    life.throwIfAborted();
    life.addEventListener("abort", onEnd, { once: true }); // until the connection is in #connection
    try {
      const opened = this.#client._open(request, abort.signal);
      const answer = await within(opened, STREAM_TIMES.silence, life);
      if (!answer) throw connectionError(request, `no answer for ${STREAM_TIMES.silence / 1000} seconds`, []);
      if (answer.status !== 200) throw await refusal(answer, life);
      const connection: Connection = {
        abort,
        answer,
        chunks: answer.body[Symbol.asyncIterator](),
        parser: new SseParser(),
        read: null,
        readStarted: 0,
      };
      const end = now() + STREAM_TIMES.firstLine;
      while (!connection.parser.hasLine) {
        const left = end - now();
        if (left <= 0 || !(await this.#take(connection, left))) {
          throw new MailFetchConnectionError(
            `the stream opened but sent nothing within ${STREAM_TIMES.firstLine / 1000} seconds`,
          );
        }
      }
      life.throwIfAborted();
      this.#state.onOpen(answer.headers.date);
      this.#connection = connection;
      this.#cut = null;
    } catch (error) {
      abort.abort();
      throw error;
    } finally {
      life.removeEventListener("abort", onEnd);
    }
  }

  /** Handle the next chunk; false if none came within `timeout`. Rejects when the connection is lost. */
  async #take(connection: Connection, timeout: number): Promise<boolean> {
    if (!connection.read) {
      connection.read = connection.chunks.next();
      connection.read.catch(() => {}); // it can fail while nobody waits for it
      connection.readStarted = now();
    }
    const silence = connection.readStarted + STREAM_TIMES.silence - now();
    let result: IteratorResult<Uint8Array> | null;
    try {
      result = await within(connection.read, Math.min(timeout, silence), this.#life.signal);
    } catch (error) {
      this.#life.signal.throwIfAborted();
      throw connection.answer.failed(error);
    }
    if (!result) {
      if (timeout < silence) return false;
      throw connection.answer.failed(new Error(`no data for ${STREAM_TIMES.silence / 1000} seconds`));
    }
    connection.read = null;
    if (result.done) throw connection.answer.failed(new Error("the server closed the stream"));
    for (const event of connection.parser.feed(result.value)) {
      if (event.event !== "message.received") continue;
      const message = this.#readable(() => parseBody(Buffer.from(event.data), messageFromJson));
      if (!message) this.#state.skip(event.id);
      else if (this.#state.accept(message, event.id)) this.#queue.push(message);
    }
    this.#state.retry = connection.parser.retry ?? this.#state.retry;
    return true;
  }

  async #read(connection: Connection, deadline: number | null): Promise<void> {
    const left = deadline === null ? Number.POSITIVE_INFINITY : deadline - now();
    await this.#orCut(async () => {
      if (left > 0 && (await this.#take(connection, left))) return;
      throw this.#state.timeoutError(this.#timeout ?? 0, null);
    });
  }

  async #reconnect(deadline: number | null): Promise<void> {
    const cut = this.#cut ?? new MailFetchConnectionError("the connection was lost");
    let delay = this.#state.reconnectDelay(cut, this.#client._now(), this.#tried);
    if (delay === null) {
      const failure = this.#state.gaveUp(cut);
      this._end(new MailFetchError(`the stream ended after an error: ${failure.message}`));
      throw failure;
    }
    if (deadline !== null) {
      const left = deadline - now();
      if (left <= 0) throw this.#state.timeoutError(this.#timeout ?? 0, cut);
      delay = Math.min(delay, left);
    }
    await this.#client._sleep(delay, this.#life.signal);
    this.#tried = true;
    this.#state.beginReconnect();
    await this.#orCut(() => this._connect());
  }

  /** The message, or null for one that cannot be read; its error is kept for nextMessage(). */
  #readable(read: () => Message): Message | null {
    try {
      return read();
    } catch (error) {
      this.#badEvent ??= error as MailFetchError;
      return null;
    }
  }

  /** Connected again before any message: the messages since the first connection, oldest first. */
  async #fillGap(deadline: number | null): Promise<void> {
    const life = this.#life.signal;
    const stop = new AbortController();
    const onEnd = () => stop.abort();
    life.addEventListener("abort", onEnd);
    try {
      const left = deadline === null ? Number.POSITIVE_INFINITY : deadline - now();
      const items = await within(this.#listGap(stop.signal), left, life);
      // The next call reads the list again.
      if (!items) throw this.#state.timeoutError(this.#timeout ?? 0, null);
      const missed = items
        .map((item) => this.#readable(() => convert(item, messageFromJson)))
        .filter((message) => message !== null && this.#state.accept(message)) as Message[];
      this.#queue = inReceivedOrder([...this.#queue, ...missed]);
      this.#state.gapPending = false;
    } finally {
      life.removeEventListener("abort", onEnd);
      stop.abort();
    }
  }

  async #listGap(signal: AbortSignal): Promise<unknown[]> {
    const items: unknown[] = [];
    let cursor: string | null = null;
    do {
      // Over new connections: the kept ones may have died together with the stream.
      const response = await this.#client._call(this.#state.gapRequest(cursor), signal, null);
      const page = parseBody(response.body, rawMessagePage);
      items.push(...page.items);
      cursor = page.cursor;
    } while (cursor !== null);
    return items;
  }

  /** Run `work`; an error of the API or the connection means: connect again at the next turn of the loop. */
  async #orCut(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.#life.signal.throwIfAborted();
      if (!(error instanceof APIError || error instanceof MailFetchConnectionError)) throw error;
      this.#disconnect();
      this.#cut = error;
    }
  }

  #disconnect(): void {
    this.#connection?.abort.abort();
    this.#connection = null;
  }
}

/** The error for an answer that is not a stream. */
async function refusal(answer: OpenAnswer, signal: AbortSignal): Promise<MailFetchError> {
  const read = async () => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of answer.body) chunks.push(chunk);
    return Buffer.concat(chunks);
  };
  const body = await within(read(), STREAM_TIMES.firstLine, signal).catch(() => null);
  signal.throwIfAborted();
  const error = errorFromResponse({ ...answer, body: body ?? Buffer.alloc(0) });
  return error ?? new MailFetchConnectionError(`The stream answered ${answer.status}, not 200.`);
}
