/**
 * One request over a new connection of its own, for what fetch cannot do: a proxy from HTTPS_PROXY, HTTP_PROXY and
 * NO_PROXY, and a connection that is certainly not an old, dead one from fetch's pool.
 */
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { MailFetchError } from "./errors.ts";
import { clearTimer, setTimer } from "./time.ts";

type Env = Readonly<Record<string, string | undefined>>;

export interface ProxyChoice {
  /** A proxy variable is set, even if this request goes direct. */
  readonly configured: boolean;
  /** null: a direct connection. */
  readonly proxy: URL | null;
  /** Credentials of all proxy variables: they must never appear in an error. */
  readonly secrets: readonly string[];
}

/** The proxy for `target` by the rules of Python's urllib. Throws for a value that cannot be used. */
export function chooseProxy(target: URL, env: Env): ProxyChoice {
  const values = {
    // In a CGI program HTTP_PROXY can come from a header of the request ("httpoxy").
    http: env.http_proxy ?? (env.REQUEST_METHOD === undefined ? env.HTTP_PROXY : undefined),
    https: env.https_proxy ?? env.HTTPS_PROXY, // an empty lower case value disables the upper case one
  };
  const secrets = [env.http_proxy, env.HTTP_PROXY, env.https_proxy, env.HTTPS_PROXY].flatMap(credentials);
  const configured = Boolean(env.http_proxy || env.HTTP_PROXY || env.https_proxy || env.HTTPS_PROXY);
  const value = target.protocol === "https:" ? values.https : values.http;
  if (!value || isExcluded(hostOf(target), env.no_proxy ?? env.NO_PROXY ?? "")) {
    return { configured, proxy: null, secrets };
  }
  const name = target.protocol === "https:" ? "HTTPS_PROXY" : "HTTP_PROXY";
  const text = withScheme(value);
  const scheme = text.slice(0, text.indexOf("://")).toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    throw new MailFetchError(
      `Unsupported proxy scheme ${JSON.stringify(scheme)} in ${name}: use an http:// or https:// proxy.`,
    );
  }
  if (!URL.canParse(text)) throw new MailFetchError(`${name} is not a valid URL.`); // not quoted: may hold a password
  return { configured, proxy: new URL(text), secrets };
}

function withScheme(value: string): string {
  return value.includes("://") ? value : `http://${value}`;
}

/** The parts of a proxy variable to mask, as written and decoded; also of a value that is not a valid URL. */
function credentials(value: string | undefined): string[] {
  if (!value?.includes("@")) return [];
  const userinfo =
    withScheme(value)
      .split("://")[1]
      ?.replace(/@[^@]*$/, "") ?? "";
  const password = userinfo.includes(":") ? userinfo.slice(userinfo.indexOf(":") + 1) : "";
  return [userinfo, password, decode(password)].filter(Boolean);
}

/** Percent-decoding that keeps what is not a valid escape, as Python does ("100%"). */
function decode(text: string): string {
  return text.replace(/(%[0-9a-f]{2})+/gi, (escapes) => {
    try {
      return decodeURIComponent(escapes);
    } catch {
      return escapes;
    }
  });
}

/** NO_PROXY: "*", or names that match the host itself and its subdomains. */
function isExcluded(host: string, noProxy: string): boolean {
  if (noProxy.trim() === "*") return true;
  return noProxy
    .split(",")
    .map((name) => name.trim().replace(/^\.+/, "").toLowerCase())
    .some((name) => name !== "" && (host === name || host.endsWith(`.${name}`)));
}

/** The host for a socket: an IPv6 address without its brackets. */
function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

function portOf(url: URL): number {
  return Number(url.port) || (url.protocol === "https:" ? 443 : 80);
}

function proxyHeaders(proxy: URL): Record<string, string> {
  if (!proxy.username && !proxy.password) return {};
  const text = `${decode(proxy.username)}:${decode(proxy.password)}`;
  return { "Proxy-Authorization": `Basic ${Buffer.from(text).toString("base64")}` };
}

export interface Init {
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | null;
  readonly signal: AbortSignal;
}

/** The part of a fetch Response that the client uses. */
export interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: AsyncIterable<Uint8Array> | null;
}

/** Like fetch, over one socket of its own: through `proxy`, or direct when it is null. */
export async function socketFetch(
  url: string,
  init: Init,
  proxy: URL | null,
  connectTimeout = 10_000,
): Promise<Answer> {
  const target = new URL(url);
  const socket = await connect(target, proxy, init.signal, connectTimeout);
  checkAlive(socket);
  // A proxy gets the whole URL for http; for https it only sees the tunnel.
  const viaProxy = proxy !== null && target.protocol === "http:";
  const request = http.request({
    createConnection: () => socket,
    method: init.method,
    path: viaProxy ? target.href : target.pathname + target.search,
    headers: { Host: target.host, ...init.headers, ...(viaProxy ? proxyHeaders(proxy) : {}) },
    signal: init.signal,
  });
  return new Promise((resolve, reject) => {
    request.on("error", reject); // stays: a cut after the headers comes here too, and would end the process
    request.on("close", () => reject(new Error("the connection was closed"))); // for example after a 101
    request.on("response", (response) => {
      const headers = new Headers();
      for (const [name, values] of Object.entries(response.headersDistinct)) {
        for (const value of values ?? []) headers.append(name, value);
      }
      resolve({ status: response.statusCode ?? 0, headers, body: response });
    });
    request.end(init.body ?? undefined);
  });
}

/** http.request on a socket that is already closed never reports anything: the caller would wait for its timeout. */
function checkAlive(socket: net.Socket): void {
  if (socket.destroyed) throw new Error("the connection was closed");
}

/** A socket on which the API answers: TCP, the tunnel and TLS, all within `timeout`. */
async function connect(
  target: URL,
  proxy: URL | null,
  signal: AbortSignal,
  timeout: number,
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
  const open = (url: URL): Promise<net.Socket> => {
    const address = { host: hostOf(url), port: portOf(url) };
    if (url.protocol === "http:") return ready(net.connect(address), "connect");
    return ready(tls.connect({ ...address, ...serverName(address.host) }), "secureConnect");
  };

  let stop = (_error: Error) => {};
  const stopped = new Promise<never>((_, reject) => {
    stop = reject;
  });
  const onAbort = () => stop(new Error("aborted"));
  signal.addEventListener("abort", onAbort);
  const timer = setTimer(() => stop(new Error(`no connection within ${timeout / 1000} seconds`)), timeout);
  const work = async () => {
    const socket = await open(proxy ?? target);
    if (!proxy || target.protocol === "http:") return socket;
    await tunnel(socket, target, proxy);
    const host = hostOf(target);
    return ready(tls.connect({ socket, host, ...serverName(host) }), "secureConnect");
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

/** SNI takes only names, not addresses. */
function serverName(host: string): { servername?: string } {
  return net.isIP(host) ? {} : { servername: host };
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
