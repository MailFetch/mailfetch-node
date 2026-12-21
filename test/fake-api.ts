/** A small local HTTP server with scripted answers. */
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface Recorded {
  method: string;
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
  stall?: number; // ms between the headers and the body
}

export class FakeApi {
  readonly requests: Recorded[] = [];
  readonly #answers: Answer[] = [];
  #disconnects = 0;
  readonly #server = http.createServer((request, response) => {
    this.#handle(request, response).catch(() => request.socket.destroy());
  });

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    return this;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  /** Clients that closed the connection before their answer was complete. */
  get disconnects(): number {
    return this.#disconnects;
  }

  /** Queue answers; they are used in order. */
  answer(...answers: Answer[]): void {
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
    this.requests.push({
      method: request.method ?? "",
      target: request.url ?? "",
      path: url.pathname,
      params: Object.fromEntries(url.searchParams),
      headers: request.headers,
      body,
    });
    response.on("close", () => {
      if (!response.writableFinished) this.#disconnects++;
    });
    const answer = this.#answers.shift() ?? { status: 599, body: "no scripted answer" };
    if (answer.delay) await pause(answer.delay);
    if (answer.cut) {
      request.socket.destroy();
      return;
    }
    if (answer.raw !== undefined) {
      request.socket.end(answer.raw);
      return;
    }
    const headers = { ...answer.headers };
    if (answer.json !== undefined) headers["Content-Type"] = "application/json";
    response.writeHead(answer.status ?? 200, headers);
    if (answer.stall) {
      response.flushHeaders();
      await pause(answer.stall);
    }
    for (const chunk of answer.slow ?? []) {
      response.write(chunk);
      await pause(60);
    }
    response.end(answer.json !== undefined ? JSON.stringify(answer.json) : answer.body);
  }
}

export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
