/**
 * The way most users with a proxy go: an https API through a tunnel. The key and the certificate are made for this run
 * only, with openssl. The client runs in its own process, which trusts them.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import tls from "node:tls";
import { FakeApi } from "./fake-api.ts";
import { runProgram } from "./helpers.ts";

const folder = mkdtempSync(join(tmpdir(), "mailfetch-tls-"));
const [keyFile, certFile] = [join(folder, "key.pem"), join(folder, "cert.pem")];
const proxy = new FakeApi();
const seen: Record<"host" | "sni" | "alpn" | "length" | "body", unknown>[] = [];
let api: https.Server | undefined;
let tlsProxy: tls.Server | undefined;

const portOf = (server: net.Server | undefined) => {
  assert.ok(server);
  return (server.address() as AddressInfo).port;
};
const listen = (server: net.Server) => new Promise<void>((done) => server.listen(0, "127.0.0.1", done));

/** The reason to skip, or false. Only a missing openssl skips these tests: one that fails is an error. */
function missingOpenssl(): string | false {
  const { error } = spawnSync("openssl", ["version"]);
  if (!error) return false;
  return `openssl cannot be started (${(error as NodeJS.ErrnoException).code}): the TLS proxy tests did NOT run`;
}
const skip = missingOpenssl();

before(async () => {
  if (skip) return;
  const subject = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,DNS:api.test"];
  const kind = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"];
  execFileSync("openssl", [...kind, "-keyout", keyFile, "-out", certFile, ...subject], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const identity = { key: readFileSync(keyFile), cert: readFileSync(certFile) };
  api = https.createServer(identity, async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { host, "content-length": length } = request.headers;
    seen.push({
      host,
      sni: (request.socket as tls.TLSSocket).servername,
      length,
      body,
    } as (typeof seen)[number]);
    if (request.url === "/v1/wait") response.writeHead(204).end();
    else response.end(JSON.stringify({ domains: ["pluh.app"] }));
  });
  await listen(api);
  await proxy.start();
  proxy.onTunnel = (socket) => {
    const upstream = net.connect(portOf(api), "127.0.0.1");
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.pipe(socket).pipe(upstream);
  };
  // The same proxy behind TLS.
  tlsProxy = tls.createServer(identity, (socket) => {
    const upstream = net.connect(Number(new URL(proxy.url).port), "127.0.0.1");
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.pipe(socket).pipe(upstream);
  });
  await listen(tlsProxy);
});

after(async () => {
  rmSync(folder, { recursive: true, force: true });
  tlsProxy?.close();
  api?.close();
  api?.closeAllConnections();
  if (tlsProxy) await proxy.stop();
});

function run(baseUrl: string, proxyUrl: string): Promise<string> {
  const code = `
    import { send } from "./src/http.ts";
    import { MailFetch } from "./src/index.ts";
    const mf = new MailFetch({ apiKey: "k", baseUrl: "${baseUrl}" });
    const account = { baseUrl: "${baseUrl}", apiKey: "k" };
    mf._sleep = async () => {};
    const { signal } = new AbortController();
    const post = { method: "POST", path: "/v1/addresses", body: '{"local":"a"}' };
    try {
      console.log(JSON.stringify(await mf.domains()));
      console.log((await send(account, null, { method: "GET", path: "/v1/wait" }, 1000, signal)).status);
      console.log((await send(account, null, post, 1000, signal)).status);
    } catch (error) {
      console.log(error.name, error.message);
    }`;
  return runProgram(code, { ...process.env, HTTPS_PROXY: proxyUrl, NODE_EXTRA_CA_CERTS: certFile });
}

test("an https API through an http proxy and through an https proxy", { skip }, async () => {
  for (const url of [proxy.url, `https://localhost:${portOf(tlsProxy)}`]) {
    seen.length = 0;
    const tunnels = proxy.requests.length;
    assert.deepEqual((await run("https://api.test", url)).trim().split("\n"), ['["pluh.app"]', "204", "200"]);
    assert.equal(proxy.requests.length, tunnels + 3);
    assert.equal(proxy.requests.at(-1)?.target, "api.test:443");
    assert.deepEqual(
      seen.map((request) => [request.host, request.sni]),
      Array(3).fill(["api.test", "api.test"]),
    );
    assert.deepEqual([seen[2]?.length, seen[2]?.body], ["13", '{"local":"a"}']);
  }
});

test("a certificate for another name is refused", { skip }, async () => {
  seen.length = 0;
  assert.match(
    await run("https://other.test", proxy.url),
    /MailFetchConnectionError .*ERR_TLS_CERT_ALTNAME_INVALID/,
  );
  assert.equal(seen.length, 0);
});
