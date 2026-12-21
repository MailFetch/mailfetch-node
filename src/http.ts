/**
 * The only transport: HTTP/1.1 on node:http, over connections that are opened here. Timeouts, proxies, errors and the
 * masking of secrets are in this file, for short requests, waits and streams alike.
 */
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { types } from "node:util";
import { type ApiRequest, type ApiResponse, buildUrl, connectionError, requestHeaders } from "./core.ts";
import type { MailFetchConnectionError } from "./errors.ts";
import { chooseProxy, hostOf, proxyEnv, proxyHeaders } from "./proxy.ts";
import { clearTimer, setTimer } from "./time.ts";

const CONNECT_TIMEOUT = 10_000; // ms for TCP, the tunnel and TLS together
const IDLE_TIMEOUT = 4000; // ms; a longer unused connection may be dead without a sign

/** What a request needs to get its connection. In an option of its own: node:http drops `signal` for an agent. */
interface Route {
  readonly target: URL;
  readonly proxy: URL | null;
  readonly signal: AbortSignal;
}

/** The kept connections of one client. Only for short requests: a wait, a stream and a retry open a new one. */
export class Pool extends http.Agent {
  constructor() {
    super({ keepAlive: true, timeout: IDLE_TIMEOUT });
  }

  override getName(options?: object): string {
    const { target, proxy } = (options as { route: Route }).route;
    return `${target.origin} ${proxy?.host ?? "direct"}`;
  }

  override createConnection(options: object, done?: (error: Error | null, socket: Duplex) => void): null {
    const { target, proxy, signal } = (options as { route: Route }).route;
    connect(target, proxy, signal).then(
      (socket) => done?.(null, socket),
      (error) => done?.(error, undefined as never),
    );
    return null;
  }
}

/** The API and the account of a client. */
export interface Account {
  readonly baseUrl: string;
  readonly apiKey: string;
}

/** An answer whose body has not been read yet. */
export interface OpenAnswer {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: http.IncomingMessage;
  /** The connection error for a failure while the body is read. */
  readonly failed: (error: unknown) => MailFetchConnectionError;
}

/**
 * Send once and wait for the headers. `pool` null: over a new connection. Rejects with a MailFetchConnectionError, or
 * with a MailFetchError for a proxy setting that cannot be used. An abort of `signal` ends the connection at any time;
 * then the error says nothing useful, and the caller has to look at its signal.
 */
export async function open(
  account: Account,
  pool: Pool | null,
  request: ApiRequest,
  signal: AbortSignal,
): Promise<OpenAnswer> {
  const target = new URL(buildUrl(account.baseUrl, request));
  const { proxy, secrets } = chooseProxy(target, proxyEnv(process.env, process.platform));
  const failed = (error: unknown) => connectionError(request, describe(error), [account.apiKey, ...secrets]);
  try {
    const response = await start(
      target,
      proxy,
      pool,
      request,
      requestHeaders(request, account.apiKey),
      signal,
    );
    return { status: response.statusCode ?? 0, headers: response.headers, body: response, failed };
  } catch (error) {
    throw failed(error);
  }
}

async function start(
  target: URL,
  proxy: URL | null,
  pool: Pool | null,
  request: ApiRequest,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<http.IncomingMessage> {
  // A proxy gets the whole URL for http; for https it only sees the tunnel.
  const viaProxy = proxy !== null && target.protocol === "http:";
  const options: http.RequestOptions = {
    method: request.method,
    path: viaProxy ? target.href : target.pathname + target.search,
    headers: { Host: target.host, ...headers, ...(viaProxy ? proxyHeaders(proxy) : {}) },
    signal,
  };
  if (pool) {
    const route: Route = { target, proxy, signal };
    Object.assign(options, { agent: pool, route });
  } else {
    const socket = await connect(target, proxy, signal);
    checkAlive(socket);
    options.createConnection = () => socket;
  }
  return new Promise((resolve, reject) => {
    const sent = http.request(options);
    sent.on("error", reject); // stays: a cut after the headers comes here too, and would end the process
    sent.on("close", () => reject(new Error("the connection was closed"))); // for example after a 101
    sent.on("response", resolve);
    sent.end(request.body);
  });
}

/**
 * Send once and read the whole body. Rejects like `open()`, or with the reason of `signal`.
 * `readTimeout` is the longest silence in ms, not the total: the headers and every chunk start it again.
 */
export async function send(
  account: Account,
  pool: Pool | null,
  request: ApiRequest,
  readTimeout: number,
  signal: AbortSignal,
): Promise<ApiResponse> {
  signal.throwIfAborted();
  const attempt = new AbortController();
  const onAbort = () => attempt.abort();
  signal.addEventListener("abort", onAbort);
  const timer = setTimer(onAbort, readTimeout);
  let answer: OpenAnswer | null = null;
  try {
    answer = await open(account, pool, request, attempt.signal);
    timer.refresh();
    const chunks: Uint8Array[] = [];
    for await (const chunk of answer.body) {
      timer.refresh();
      chunks.push(chunk);
    }
    // A body without a length ends with its connection: node:http also ends it normally when we aborted it.
    attempt.signal.throwIfAborted();
    return { status: answer.status, headers: answer.headers, body: Buffer.concat(chunks) };
  } catch (error) {
    signal.throwIfAborted();
    if (attempt.signal.aborted) {
      throw connectionError(request, `no answer for ${readTimeout / 1000} seconds`, [account.apiKey]);
    }
    throw answer ? answer.failed(error) : error;
  } finally {
    clearTimer(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

/** A socket on which the API answers: TCP, the tunnel and TLS, all within `timeout`. */
export async function connect(
  target: URL,
  proxy: URL | null,
  signal: AbortSignal,
  timeout = CONNECT_TIMEOUT,
): Promise<net.Socket> {
  signal.throwIfAborted();
  const sockets: net.Socket[] = [];
  /** Register a new socket and wait until it is ready. */
  const ready = (socket: net.Socket, event: "connect" | "secureConnect"): Promise<net.Socket> => {
    sockets.push(socket);
    return new Promise((resolve, reject) => {
      socket.once(event, () => resolve(socket));
      socket.on("error", reject); // stays for good: an error without a listener ends the process
      socket.on("close", () => reject(new Error("the connection was closed")));
    });
  };
  const openTo = (url: URL): Promise<net.Socket> => {
    const address = { host: hostOf(url), port: portOf(url) };
    if (url.protocol === "http:") return ready(net.connect(address), "connect");
    return ready(tls.connect({ ...address, ...tlsOptions(address.host) }), "secureConnect");
  };

  let stop = (_error: Error) => {};
  const stopped = new Promise<never>((_, reject) => {
    stop = reject;
  });
  const onAbort = () => stop(new Error("aborted"));
  signal.addEventListener("abort", onAbort);
  const timer = setTimer(() => stop(new Error(`no connection within ${timeout / 1000} seconds`)), timeout);
  const work = async () => {
    const socket = await openTo(proxy ?? target);
    if (!proxy || target.protocol === "http:") return socket;
    await tunnel(socket, target, proxy);
    const host = hostOf(target);
    return ready(tls.connect({ socket, host, ...tlsOptions(host) }), "secureConnect");
  };
  try {
    return await Promise.race([work(), stopped]);
  } catch (error) {
    for (const socket of sockets) socket.destroy();
    throw error;
  } finally {
    clearTimer(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

function portOf(url: URL): number {
  return Number(url.port) || (url.protocol === "https:" ? 443 : 80);
}

/** SNI takes only names, not addresses. */
function tlsOptions(host: string): tls.ConnectionOptions {
  return { ALPNProtocols: ["http/1.1"], ...(net.isIP(host) ? {} : { servername: host }) };
}

/** http.request on a socket that is already closed never reports anything: the caller would wait for its timeout. */
function checkAlive(socket: net.Socket): void {
  if (socket.destroyed) throw new Error("the connection was closed");
}

/** Ask the proxy for a tunnel to the API. The API key is not in this request. */
async function tunnel(socket: net.Socket, target: URL, proxy: URL): Promise<void> {
  checkAlive(socket);
  const address = `${target.hostname}:${portOf(target)}`;
  const request = http.request({
    createConnection: () => socket,
    method: "CONNECT",
    path: address,
    headers: { Host: address, ...proxyHeaders(proxy) },
  });
  return new Promise((resolve, reject) => {
    request.on("error", reject);
    request.on("close", () => reject(new Error("the connection was closed")));
    request.on("connect", (response) => {
      const status = response.statusCode ?? 0;
      if (status >= 200 && status < 300) resolve();
      else reject(new Error(`the proxy answered ${status} to CONNECT`));
    });
    request.end();
  });
}

/** The reason in an error of the network; the message of an AggregateError is empty, so its first error is used. */
function describe(error: unknown): string {
  // No instanceof: in Jest these errors come from another realm.
  let inner = error;
  if (types.isNativeError(inner) && "errors" in inner && Array.isArray(inner.errors)) inner = inner.errors[0];
  if (!types.isNativeError(inner)) return "the connection failed";
  const code = (inner as NodeJS.ErrnoException).code;
  return code ? `${code}: ${inner.message}` : inner.message;
}

/** Resolve after `ms`; reject at once with the reason of `signal`. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimer(timer);
      reject(signal.reason);
    };
    const timer = setTimer(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, Math.ceil(ms)); // a timer drops the fraction and would end before the deadline
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** The result of `promise`, or null after `ms`; rejects at once with the reason of `signal`. */
export async function within<T>(promise: Promise<T>, ms: number, signal: AbortSignal): Promise<T | null> {
  const stop = new AbortController();
  const onAbort = () => stop.abort(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener("abort", onAbort);
  try {
    // A promise that is already done wins, also with ms = 0.
    return await Promise.race([
      promise,
      sleep(Math.min(Math.max(0, ms), 2 ** 31 - 1), stop.signal).then(() => null),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
    stop.abort();
  }
}
