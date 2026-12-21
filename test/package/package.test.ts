/** The packed package, installed by npm into an empty project. Needs `npm run build` first. */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

const project = mkdtempSync(join(tmpdir(), "mailfetch-package-"));
after(() => rmSync(project, { recursive: true, force: true }));

/** npm, started with node: on Windows it is a .cmd file, which execFile cannot start. */
function npm(cwd: string, ...args: string[]): string {
  const cli = process.env.npm_execpath;
  assert.ok(cli, "run this with npm run test:package");
  return execFileSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 60_000 });
}
npm(".", "pack", "--pack-destination", project);
const tarball = readdirSync(project).find((name) => name.endsWith(".tgz"));
writeFileSync(join(project, "package.json"), '{ "private": true }');
npm(project, "install", "--offline", "--no-audit", "--no-fund", `./${tarball}`);

/** Run Node in the project; rejects with everything the program wrote. */
function run(...args: string[]): Promise<string> {
  return new Promise((done, fail) => {
    execFile(process.execPath, args, { cwd: project, timeout: 60_000 }, (error, stdout, stderr) =>
      error ? fail(new Error(`${error.message}\n${stdout}${stderr}`)) : done(stdout.trim()),
    );
  });
}

function file(name: string, text: string): string {
  writeFileSync(join(project, name), text);
  return name;
}

test("the package has only the files it needs", () => {
  const folder = join(project, "node_modules", "mailfetch");
  const files = readdirSync(folder, { recursive: true, encoding: "utf8" }).map((name) =>
    name.replaceAll("\\", "/"),
  );
  const allowed = /^(package\.json|README\.md|CHANGELOG\.md|LICENSE|dist|dist\/[a-z-]+(\.d\.ts|\.js))$/;
  assert.deepEqual(
    files.filter((name) => !allowed.test(name)),
    [],
  );
  for (const name of ["LICENSE", "README.md", "CHANGELOG.md", "dist/index.js", "dist/index.d.ts"])
    assert.ok(files.includes(name), name);
});

// instanceof with an error we make and with one that the package throws.
const CHECK = `
  const error = new WaitTimeoutError("text", "to", 5);
  if (!(error instanceof WaitTimeoutError && error instanceof MailFetchError && error instanceof Error)) throw error;
  let thrown;
  try { new MailFetch({ apiKey: "" }); } catch (caught) { thrown = caught; }
  if (!(thrown instanceof MailFetchError) || thrown.name !== "MailFetchError") throw new Error("wrong class");
`;

test("named imports from an ESM file", async () => {
  const name = file(
    "esm.mjs",
    `import { MailFetch, MailFetchError, WaitTimeoutError } from "mailfetch"; ${CHECK} console.log("ok");`,
  );
  assert.equal(await run(name), "ok");
});

test("require from a CommonJS file", async () => {
  const name = file(
    "cjs.cjs",
    `const { MailFetch, MailFetchError, WaitTimeoutError } = require("mailfetch"); ${CHECK} console.log("ok");`,
  );
  assert.equal(await run(name), "ok");
});

test("import and require give the same classes", async () => {
  file(
    "thrower.cjs",
    `const { WaitTimeoutError } = require("mailfetch"); module.exports = new WaitTimeoutError("a", "b", 1);`,
  );
  const name = file(
    "both.mjs",
    `import { WaitTimeoutError } from "mailfetch"; import error from "./thrower.cjs";
     console.log(error instanceof WaitTimeoutError);`,
  );
  assert.equal(await run(name), "true");
});

const TYPED = `
import { MailFetch, type MailFetchOptions, type Me, RateLimitError, WaitTimeoutError } from "mailfetch";
export async function example(options: MailFetchOptions): Promise<Date> {
  const mf = new MailFetch(options);
  const to: string = await mf.newAddress("signup", { domain: "pluh.app" });
  try {
    const me: Me = await mf.me();
    return me.usage.monthResetsAt;
  } catch (error) {
    if (error instanceof WaitTimeoutError) console.log(error.timeout.toFixed(), to);
    if (error instanceof RateLimitError) console.log(error.retryAfterMs?.toFixed());
    throw error;
  } finally {
    await mf.close();
  }
}
// @ts-expect-error an unknown option
new MailFetch({ key: "x" });
// @ts-expect-error internal
new MailFetch()._call;
`;

for (const [resolution, module, names] of [
  ["node16", "node16", ["types.mts", "types.cts"]],
  ["bundler", "esnext", ["types.ts"]],
] as const) {
  test(`types with moduleResolution ${resolution}`, async () => {
    const options = ["--noEmit", "--strict", "--target", "es2022", "--lib", "es2022"];
    options.push("--module", module, "--moduleResolution", resolution);
    options.push("--types", "node", "--typeRoots", resolve("node_modules/@types"));
    const compiler = resolve("node_modules/typescript/bin/tsc");
    assert.equal(await run(compiler, ...options, ...names.map((name) => file(name, TYPED))), "");
  });
}

// What the examples of the README take from the reader's project.
const README_STUBS = `
declare function signUp(to: string): Promise<void>;
declare function sendDigests(): Promise<void>;
declare function requestPasswordReset(to: string): Promise<void>;
declare function afterAll(run: () => Promise<void>): void;
declare function test(name: string, run: () => Promise<void>, timeout: number): void;
declare function expect(value: unknown): { toMatch(pattern: RegExp): void };
declare module "@playwright/test" {
  type Page = { goto(url: string): Promise<void>; fill(at: string, text: string): Promise<void>; click(at: string): Promise<void> };
  export const test: {
    (name: string, run: (fixtures: { page: Page }) => Promise<void>): void;
    afterAll(run: () => Promise<void>): void;
    setTimeout(ms: number): void;
  };
  export function expect(value: unknown): { not: { toBeNull(): void } };
}
declare module "express" {
  type Request = { body: any; headers: import("node:http").IncomingHttpHeaders };
  type Run = (request: Request, response: { sendStatus(status: number): void }) => void;
  const express: { (): { post(path: string, raw: object, run: Run): void }; raw(options: { type: string }): object };
  export default express;
}
`;

test("the examples of the README have the right types", async () => {
  const readme = readFileSync("README.md", "utf8");
  const names = [...readme.matchAll(/```ts\n(.*?)```/gs)].map(([, code = ""], index) => {
    const given = [
      code.includes('from "mailfetch"') ? "" : 'declare const mf: import("mailfetch").MailFetch;',
      code.includes("const to =") ? "" : "declare const to: string;",
      "export {};",
    ];
    return file(`readme${index + 1}.mts`, `${given.join("\n")}\n${code}`);
  });
  assert.ok(names.length >= 9, `${names.length} examples`);
  const options = ["--noEmit", "--strict", "--target", "es2022", "--lib", "es2022,esnext.disposable"];
  options.push("--module", "node16", "--types", "node", "--typeRoots", resolve("node_modules/@types"));
  const compiler = resolve("node_modules/typescript/bin/tsc");
  assert.equal(await run(compiler, ...options, file("stubs.d.ts", README_STUBS), ...names), "");
});

test("the README uses only the example account", () => {
  const addresses = readFileSync("README.md", "utf8").match(/[\w.+-]+@[\w-]+\.[\w.-]+\w/g) ?? [];
  for (const address of addresses) assert.match(address, /^((.+\.)?kd34@pluh\.app|support@mailfetch\.dev)$/);
});

test("await using closes the stream when the code after it throws", async () => {
  const name = file(
    "using.mts",
    `import http from "node:http";
     import type { AddressInfo } from "node:net";
     import { MailFetch } from "mailfetch";
     let closed = 0;
     const server = http.createServer((request, response) => {
       response.on("close", () => closed++);
       response.writeHead(200, { "Content-Type": "text/event-stream" });
       response.write("retry: 3000\\n\\n");
     });
     await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
     const baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
     await using mf = new MailFetch({ apiKey: "k", baseUrl });
     try {
       await using events = await mf.stream({ tag: "signup" });
       console.log(typeof events.nextMessage);
       throw new Error("sign-up failed");
     } catch (error) {
       console.log((error as Error).message);
     }
     while (closed === 0) await new Promise((resolve) => setTimeout(resolve, 5));
     server.close(() => console.log("closed"));`,
  );
  // es2022 has no "await using": the compiler writes the clean-up out, so this also runs on Node 22.
  const options = [
    "--strict",
    "--target",
    "es2022",
    "--lib",
    "es2022,esnext.disposable",
    "--module",
    "node16",
  ];
  options.push("--types", "node", "--typeRoots", resolve("node_modules/@types"));
  assert.equal(await run(resolve("node_modules/typescript/bin/tsc"), ...options, name), "");
  assert.deepEqual((await run("using.mjs")).split(/\r?\n/), ["function", "sign-up failed", "closed"]);
});
