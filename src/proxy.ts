/** Which proxy a request takes, from HTTPS_PROXY, HTTP_PROXY and NO_PROXY. No I/O. */
import { MailFetchError } from "./errors.ts";

type Env = Readonly<Record<string, string | undefined>>;

export interface ProxyChoice {
  /** null: a direct connection. */
  readonly proxy: URL | null;
  /** Credentials of all proxy variables: they must never appear in an error. */
  readonly secrets: readonly string[];
}

/**
 * The environment as chooseProxy() needs it. Windows ignores the case of the names, so `http_proxy` would also find
 * HTTP_PROXY, and the rule for CGI programs below would not work. There all names are upper case, as in Python.
 */
export function proxyEnv(env: Env, platform: string): Env {
  if (platform !== "win32") return env;
  return Object.fromEntries(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]));
}

/** The proxy for `target` by the rules of Python's urllib. Throws for a value that cannot be used. */
export function chooseProxy(target: URL, env: Env): ProxyChoice {
  const values = {
    // In a CGI program HTTP_PROXY can come from a header of the request ("httpoxy").
    http: env.http_proxy ?? (env.REQUEST_METHOD === undefined ? env.HTTP_PROXY : undefined),
    https: env.https_proxy ?? env.HTTPS_PROXY, // an empty lower case value disables the upper case one
  };
  const secrets = [env.http_proxy, env.HTTP_PROXY, env.https_proxy, env.HTTPS_PROXY].flatMap(credentials);
  const value = target.protocol === "https:" ? values.https : values.http;
  if (!value || isExcluded(hostOf(target), env.no_proxy ?? env.NO_PROXY ?? "")) {
    return { proxy: null, secrets };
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
  return { proxy: new URL(text), secrets };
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
export function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

/** The credentials of the proxy, for the proxy only. */
export function proxyHeaders(proxy: URL): Record<string, string> {
  if (!proxy.username && !proxy.password) return {};
  const text = `${decode(proxy.username)}:${decode(proxy.password)}`;
  return { "Proxy-Authorization": `Basic ${Buffer.from(text).toString("base64")}` };
}
