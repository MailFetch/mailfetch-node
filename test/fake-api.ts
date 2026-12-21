/** A small local HTTP server with scripted answers. */
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

export interface Recorded {
  method: string;
  port: number; // of the client: the same for requests on one connection
  target: string; // as sent on the request line
  path: string;
  params: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface Answer {
  status?: number;
  json?: unknown;
  body?: string | Buffer;
  headers?: Record<string, string>;
  delay?: number; // ms before answering
  cut?: boolean; // close the connection without any answer
  raw?: string; // written as is instead of an HTTP response
  slow?: string[]; // body chunks, 60 ms apart
  before?: (request: Recorded) => void; // runs when the request arrives
  /**
   * Server-Sent Events: text to send, a pause in ms, "hold" (until the client goes away) or "cut". After the last step
   * the body ends cleanly.
   */
  stream?: (string | number | Buffer)[];
  chunked?: boolean; // of a stream; default: true
  date?: boolean; // false: a stream without a Date header
  stall?: number; // ms between the headers and the body
}

export class FakeApi {
  readonly requests: Recorded[] = [];
  readonly #answers: (Answer | ((request: Recorded) => Answer))[] = [];
  #disconnects = 0;
  readonly #server = http.createServer((request, response) => {
    this.#handle(request, response).catch(() => request.socket.destroy());
  });

  /** Set it to accept CONNECT: it gets the socket of the tunnel. Otherwise the next answer's status refuses it. */
  onTunnel: ((socket: Duplex) => void) | null = null;

  async start(): Promise<this> {
    this.#server.on("connect", (request, socket) => {
      socket.on("error", () => {});
      this.requests.push({
        port: 0,
        method: "CONNECT",
        target: request.url ?? "",
        path: "",
        params: {},
        headers: request.headers,
        body: "",
      });
      if (!this.onTunnel) {
        const next = this.#answers.shift();
        const status = typeof next === "object" ? next.status : 599;
        socket.end(`HTTP/1.1 ${status} Refused\r\n\r\n`);
        return;
      }
      socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      this.onTunnel(socket);
    });
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    return this;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  /** Open connections, also unused ones. */
  connections(): Promise<number> {
    return new Promise((resolve, reject) =>
      this.#server.getConnections((error, count) => (error ? reject(error) : resolve(count))),
    );
  }

  /** Clients that closed the connection before their answer was complete. */
  get disconnects(): number {
    return this.#disconnects;
  }

  /** Queue answers; they are used in order. */
  answer(...answers: (Answer | ((request: Recorded) => Answer))[]): void {
    this.#answers.push(...answers);
  }

  async stop(): Promise<void> {
    const stopped = new Promise((resolve) => this.#server.close(resolve));
    this.#server.closeAllConnections();
    await stopped;
  }

  async #handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    let body = "";
    for await (const chunk of request) body += chunk;
    const url = new URL(request.url ?? "/", "http://localhost");
    const recorded: Recorded = {
      port: request.socket.remotePort ?? 0,
      method: request.method ?? "",
      target: request.url ?? "",
      path: url.pathname,
      params: Object.fromEntries(url.searchParams),
      headers: request.headers,
      body,
    };
    this.requests.push(recorded);
    response.on("close", () => {
      if (!response.writableFinished) this.#disconnects++;
    });
    const next = this.#answers.shift() ?? { status: 599, body: "no scripted answer" };
    const answer = typeof next === "function" ? next(recorded) : next;
    answer.before?.(recorded);
    if (answer.delay) await serverPause(answer.delay);
    if (answer.cut) {
      request.socket.destroy();
      return;
    }
    if (answer.raw !== undefined) {
      request.socket.end(answer.raw);
      return;
    }
    if (answer.stream) {
      await this.#stream(response, answer);
      return;
    }
    const headers = { ...answer.headers };
    if (answer.json !== undefined) headers["Content-Type"] = "application/json";
    response.writeHead(answer.status ?? 200, headers);
    if (answer.stall) {
      response.flushHeaders();
      await serverPause(answer.stall);
    }
    for (const chunk of answer.slow ?? []) {
      response.write(chunk);
      await serverPause(60);
    }
    response.end(answer.json !== undefined ? JSON.stringify(answer.json) : answer.body);
  }

  async #stream(response: http.ServerResponse, answer: Answer): Promise<void> {
    response.sendDate = answer.date ?? true;
    response.chunkedEncoding = answer.chunked ?? true;
    response.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
    response.flushHeaders();
    for (const step of answer.stream ?? []) {
      if (response.destroyed) return;
      if (step === "hold") return;
      if (step === "cut") {
        response.destroy();
        return;
      }
      if (typeof step === "number") await serverPause(step);
      else await new Promise((resolve) => response.write(step, resolve));
    }
    response.end();
  }
}

export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wait until `condition` is true; an error after 5 s. */
export async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  const end = performance.now() + 5000;
  while (!(await condition())) {
    if (performance.now() > end) throw new Error(`still false: ${condition}`);
    await pause(5);
  }
}

/** Does not keep the test process alive: the answer can be one that nobody waits for any more. */
function serverPause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}
