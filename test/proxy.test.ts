import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import net, { type AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { inspect } from "node:util";
import { connect, open, Pool } from "../src/http.ts";
import * as sdk from "../src/index.ts";
import { chooseProxy, proxyEnv } from "../src/proxy.ts";
import { type Answer, FakeApi, pause, until } from "./fake-api.ts";
import { runProgram, sendTo, setup, TEST_KEY } from "./helpers.ts";

const DOMAINS = { json: { domains: ["pluh.app"] } };
const REQUEST = { method: "GET", path: "/v1/domains" } as const;
const API = new URL("https://api.mailfetch.dev/v1/me");

/** Set variables for one test. */
function setEnv(t: TestContext, values: Record<string, string>): void {
  Object.assign(process.env, values);
  t.after(() => {
    for (const name of Object.keys(values)) delete process.env[name];
  });
}

async function setupProxy(t: TestContext) {
  const proxy = await new FakeApi().start();
  t.after(() => proxy.stop());
  return { proxy, withLogin: proxy.url.replace("http://", "http://user:pw%2Fsecret@") };
}

const LOGIN = `Basic ${Buffer.from("user:pw/secret").toString("base64")}`;

function chosen(env: Record<string, string | undefined>, target: URL = API): string | null {
  return chooseProxy(target, env).proxy?.href ?? null;
}

test("which proxy: the rules of Python", () => {
  const http = new URL("http://api.mailfetch.dev/");
  assert.equal(chosen({}), null);
  assert.equal(chosen({ HTTPS_PROXY: "http://a:1" }), "http://a:1/");
  assert.equal(chosen({ HTTPS_PROXY: "a:1" }), "http://a:1/");
  assert.equal(chosen({ HTTP_PROXY: "http://a:1" }), null); // the scheme of the API decides
  assert.equal(chosen({ HTTP_PROXY: "http://a:1" }, http), "http://a:1/");
  assert.equal(chosen({ HTTPS_PROXY: "http://a:1", https_proxy: "http://b:1" }), "http://b:1/");
  assert.equal(chosen({ HTTPS_PROXY: "http://a:1", https_proxy: "" }), null);
  assert.equal(chosen({ HTTP_PROXY: "http://a:1", REQUEST_METHOD: "GET" }, http), null);
  assert.equal(chosen({ http_proxy: "http://a:1", REQUEST_METHOD: "GET" }, http), "http://a:1/");
  assert.equal(chosen({ ALL_PROXY: "http://a:1" }), null); // not read
});

test("Windows: the case of the names does not matter, and HTTP_PROXY of a CGI program is still ignored", () => {
  // Like process.env there: a name is found in any case.
  const windows = (values: Record<string, string | undefined>) =>
    proxyEnv(
      new Proxy(values, {
        get: (all, name) =>
          Object.entries(all).find(([key]) => key.toUpperCase() === String(name).toUpperCase())?.[1],
      }),
      "win32",
    );
  const http = new URL("http://api.mailfetch.dev/");
  assert.equal(chosen(windows({ Https_Proxy: "http://a:1" })), "http://a:1/");
  assert.equal(chosen(windows({ http_proxy: "http://a:1" }), http), "http://a:1/");
  assert.equal(chosen(windows({ https_proxy: "http://a:1", no_proxy: "mailfetch.dev" })), null);
  assert.equal(chosen(windows({ HTTP_PROXY: "http://a:1", REQUEST_METHOD: "GET" }), http), null);
});

test("NO_PROXY", () => {
  const direct = (no: string) => chosen({ HTTPS_PROXY: "http://a:1", NO_PROXY: no }) === null;
  for (const no of ["*", "api.mailfetch.dev", "mailfetch.dev", ".mailfetch.dev", "x.test, MailFetch.dev"]) {
    assert.equal(direct(no), true, no);
  }
  for (const no of ["", ",", "fetch.dev", "www.api.mailfetch.dev", "dev.test"])
    assert.equal(direct(no), false, no);
  assert.equal(chosen({ HTTPS_PROXY: "http://a:1", NO_PROXY: "*", no_proxy: "" }), "http://a:1/");
  assert.equal(chosen({ http_proxy: "http://a:1", NO_PROXY: "::1" }, new URL("http://[::1]:8000/")), null);
});

test("a proxy that cannot be used is a clear error without the credentials", async (t) => {
  const { api, mf, sleeps } = await setup(t);
  for (const value of [
    "socks5://user:hunter2@127.0.0.1:1080",
    "ftp://user:hunter2@a",
    "http://user:hunter2@a:port",
  ]) {
    setEnv(t, { HTTP_PROXY: value });
    await assert.rejects(mf.domains(), (error: Error) => {
      assert.equal(error.constructor, sdk.MailFetchError);
      assert.match(error.message, /HTTP_PROXY/);
      return !inspect(error).includes("hunter2");
    });
  }
  assert.deepEqual([api.requests.length, sleeps.length], [0, 0]);
});

test("an http API through a proxy", async (t) => {
  const { proxy, withLogin } = await setupProxy(t);
  setEnv(t, { HTTP_PROXY: withLogin });
  proxy.answer(DOMAINS);
  const mf = new sdk.MailFetch({ apiKey: TEST_KEY, baseUrl: "http://api.mailfetch.invalid" });
  assert.deepEqual(await mf.domains(), ["pluh.app"]);
  const [sent] = proxy.requests;
  assert.equal(sent?.target, "http://api.mailfetch.invalid/v1/domains");
  assert.equal(sent?.headers.host, "api.mailfetch.invalid");
  assert.equal(sent?.headers["proxy-authorization"], LOGIN);
  assert.equal(sent?.headers.authorization, `Bearer ${TEST_KEY}`);
});

test("an https API: a refused tunnel is retried and shows no secret", async (t) => {
  const { proxy, withLogin } = await setupProxy(t);
  setEnv(t, { HTTPS_PROXY: withLogin });
  proxy.answer({ status: 403 }, { status: 403 }, { status: 403 });
  const mf = new sdk.MailFetch({ apiKey: TEST_KEY, baseUrl: "https://api.mailfetch.invalid" });
  mf._sleep = async () => {};
  await assert.rejects(mf.domains(), (error: Error) => {
    assert.ok(error instanceof sdk.MailFetchConnectionError);
    assert.match(error.message, /the proxy answered 403 to CONNECT/);
    return !/secret|user:/.test(inspect(error));
  });
  assert.equal(proxy.requests.length, 3);
  for (const sent of proxy.requests) {
    assert.deepEqual([sent.method, sent.target], ["CONNECT", "api.mailfetch.invalid:443"]);
    assert.equal(sent.headers["proxy-authorization"], LOGIN);
    assert.equal(sent.headers.authorization, undefined); // the API key never goes to the proxy
  }
});

test("an https API: TLS starts inside the tunnel, and a cut there is a connection error", async (t) => {
  const { proxy } = await setupProxy(t);
  setEnv(t, { HTTPS_PROXY: proxy.url });
  let first: Buffer = Buffer.alloc(0);
  proxy.onTunnel = (socket) => {
    socket.once("data", (data: Buffer) => {
      first = data;
      socket.destroy();
    });
  };
  const call = sendTo("https://api.mailfetch.invalid", REQUEST, 1000, new AbortController().signal);
  await assert.rejects(call, sdk.MailFetchConnectionError);
  assert.equal(first[0], 0x16); // a TLS handshake
  assert.ok(first.includes("api.mailfetch.invalid")); // the server name
  assert.ok(!first.includes(TEST_KEY));
});

test("NO_PROXY goes direct", async (t) => {
  const { api, mf } = await setup(t);
  const { proxy, withLogin } = await setupProxy(t);
  setEnv(t, { HTTP_PROXY: withLogin, NO_PROXY: "127.0.0.1" });
  api.answer(DOMAINS, { status: 302, headers: { Location: "/elsewhere" } });
  assert.deepEqual(await mf.domains(), ["pluh.app"]);
  assert.equal(proxy.requests.length, 0);
  assert.equal(api.requests[0]?.headers["proxy-authorization"], undefined);
  assert.equal(api.requests[0]?.target, "/v1/domains");
  await assert.rejects(mf.domains(), { name: "APIError", status: 302 });
});

test("Node's own proxy support does not change the rules", async (t) => {
  const { api } = await setup(t);
  const { proxy } = await setupProxy(t);
  api.answer(DOMAINS, { status: 401 });
  // REQUEST_METHOD: by our rules HTTP_PROXY does not count then. Node would use it.
  const env = { ...process.env, HTTP_PROXY: proxy.url, REQUEST_METHOD: "GET", NODE_USE_ENV_PROXY: "1" };
  const program = `
    import { MailFetch } from "./src/index.ts";
    const mf = new MailFetch({ apiKey: "k", baseUrl: "${api.url}" });
    console.log(await mf.domains());
    await mf.wait("a").catch((error) => console.log(error.name));`;
  assert.match(await runProgram(program, env), /pluh.app.*AuthenticationError/s);
  assert.deepEqual([api.requests.length, proxy.requests.length], [2, 0]);
});

test("status, headers and bodies are the same with and without a proxy", async (t) => {
  const { api } = await setup(t);
  const { proxy } = await setupProxy(t);
  const { signal } = new AbortController();
  const answers: Answer[] = [
    { status: 204 },
    { status: 200, body: Buffer.from([0, 255, 10]), headers: { "X-Request-Id": "req_1" } },
    { status: 429, headers: { "Retry-After": "2" }, body: "slow down" },
  ];
  api.answer(...answers);
  proxy.answer(...answers);
  const post = { method: "POST", path: "/v1/addresses", body: '{"local":"ü"}' } as const;
  const direct = [];
  for (const _ of answers) direct.push(await sendTo(api.url, post, 1000, signal));
  setEnv(t, { HTTP_PROXY: proxy.url });
  for (const expected of direct) {
    const got = await sendTo(api.url, post, 1000, signal);
    assert.equal(got.status, expected.status);
    assert.deepEqual(got.body, expected.body);
    for (const name of ["x-request-id", "retry-after"]) {
      assert.equal(got.headers[name], expected.headers[name]);
    }
  }
  assert.equal(proxy.requests[0]?.body, post.body);
  assert.equal(proxy.requests[0]?.headers["content-length"], "14");
  assert.equal(proxy.requests[0]?.headers["content-type"], "application/json");
});

test("timeouts, aborts and cuts leave nothing open", async (t) => {
  const { proxy } = await setupProxy(t);
  setEnv(t, { HTTP_PROXY: proxy.url });
  const stop = new AbortController();
  const call = (timeout: number) => sendTo("http://api.test", REQUEST, timeout, stop.signal);
  proxy.answer({ delay: 2000 }, { stall: 2000, body: "x" }, { cut: true }, { delay: 2000 });
  await assert.rejects(call(300), /no answer for 0.3 seconds/);
  await assert.rejects(call(300), /no answer for 0.3 seconds/);
  await assert.rejects(call(1000), sdk.MailFetchConnectionError);
  const aborted = assert.rejects(call(1000), /my reason/);
  await pause(150);
  stop.abort(new Error("my reason"));
  await aborted;
  await until(() => proxy.disconnects === 4); // the cut one counts too
  assert.equal(getEventListeners(stop.signal, "abort").length, 0);
});

test("the password of a proxy: lenient decoding, masked as written", async (t) => {
  const { proxy } = await setupProxy(t);
  for (const [written, sent] of [
    ["100%", "100%"],
    ["p^w%2F%", "p^w/%"],
    ["%ff", "%ff"],
  ] as const) {
    setEnv(t, { HTTPS_PROXY: proxy.url.replace("http://", `http://user:${written}@`) });
    proxy.answer({ status: 407 });
    const { signal } = new AbortController();
    await assert.rejects(sendTo("https://api.test", REQUEST, 1000, signal), /answered 407/);
    const header = proxy.requests.at(-1)?.headers["proxy-authorization"] ?? "";
    assert.equal(Buffer.from(header.replace("Basic ", ""), "base64").toString(), `user:${sent}`);
    assert.ok(chooseProxy(API, process.env).secrets.includes(written));
  }
});

test("a reset after the headers, while nobody reads, does not end the process", async (t) => {
  const { api } = await setup(t);
  api.answer({ stall: 5000 });
  const { signal } = new AbortController();
  const answer = await open({ baseUrl: api.url, apiKey: TEST_KEY }, null, REQUEST, signal);
  await api.stop();
  await pause(50);
  await assert.rejects(async () => {
    for await (const _chunk of answer.body);
  }, /aborted/);
  await api.start(); // for the clean-up
});

test("a body without a length: a timeout or an abort is never a short success", async (t) => {
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => socket.write("HTTP/1.1 200 OK\r\n\r\nabc")); // and then nothing
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const kept = new Pool();
  t.after(() => kept.destroy());
  for (const pool of [null, kept]) {
    const stop = new AbortController();
    await assert.rejects(sendTo(url, REQUEST, 200, stop.signal, pool), /no answer for 0.2 seconds/);
    const aborted = assert.rejects(sendTo(url, REQUEST, 5000, stop.signal, pool), /my reason/);
    await pause(100);
    stop.abort(new Error("my reason"));
    await aborted;
  }
});

test("an answer that node:http gives up on is an error, not a hang", async (t) => {
  const { api } = await setup(t);
  const { signal } = new AbortController();
  const upgrade = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n";
  api.answer({ raw: upgrade });
  await assert.rejects(sendTo(api.url, REQUEST, 5000, signal, null), /the connection was closed/);
});

test("a proxy that never answers CONNECT", async (t) => {
  const open = new Set<net.Socket>();
  const silent = net.createServer((socket) => {
    open.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => open.delete(socket));
    socket.resume();
  });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  t.after(() => silent.close());
  const proxy = new URL(`http://127.0.0.1:${(silent.address() as AddressInfo).port}`);
  const stop = new AbortController();
  await assert.rejects(connect(API, proxy, stop.signal, 60), /no connection within 0.06 seconds/);
  const aborted = assert.rejects(connect(API, proxy, stop.signal), /aborted/);
  await until(() => open.size === 1);
  stop.abort();
  await aborted;
  await until(() => open.size === 0);
  assert.equal(getEventListeners(stop.signal, "abort").length, 0);
});
