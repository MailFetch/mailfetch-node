/** Server-Sent Events from bytes, chunk by chunk; no I/O. */

export interface SseEvent {
  readonly id: string | null;
  readonly event: string;
  readonly data: string;
}

const LF = 10;
const CR = 13;

/**
 * A chunk may end inside a line or inside a UTF-8 character: only whole lines are decoded. Lines end with LF, CRLF or
 * CR. Comments are skipped; `data` lines are joined with LF.
 */
export class SseParser {
  /** The last `retry:` in ms, or null. */
  retry: number | null = null;
  /** At least one whole line arrived. */
  hasLine = false;
  #buffer = Buffer.alloc(0);
  #data: string[] = [];
  #event = "";
  #id: string | null = null;

  feed(chunk: Uint8Array): SseEvent[] {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const events: SseEvent[] = [];
    let start = 0;
    for (let i = 0; i < this.#buffer.length; i++) {
      const byte = this.#buffer[i];
      if (byte !== LF && byte !== CR) continue;
      if (byte === CR && i + 1 === this.#buffer.length) break; // may be the first half of CRLF
      const event = this.#line(this.#buffer.toString("utf8", start, i));
      if (event) events.push(event);
      if (byte === CR && this.#buffer[i + 1] === LF) i++;
      start = i + 1;
    }
    this.#buffer = this.#buffer.subarray(start);
    return events;
  }

  #line(text: string): SseEvent | null {
    const line = this.hasLine ? text : text.replace(/^\ufeff/, "");
    this.hasLine = true;
    if (line === "") return this.#dispatch();
    const colon = line.indexOf(":");
    if (colon === 0) return null; // a comment, such as a ping
    const name = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (name === "data") this.#data.push(value);
    else if (name === "event") this.#event = value;
    else if (name === "id" && !value.includes("\0")) this.#id = value;
    else if (name === "retry" && /^[0-9]+$/.test(value)) this.retry = Number(value);
    return null;
  }

  #dispatch(): SseEvent | null {
    const event =
      this.#data.length > 0
        ? { id: this.#id, event: this.#event || "message", data: this.#data.join("\n") }
        : null;
    this.#data = [];
    this.#event = "";
    this.#id = null;
    return event;
  }
}
