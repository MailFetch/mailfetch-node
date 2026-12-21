// The built package inside Jest: its realm has its own Error and fake timers. CI runs this in an empty project that
// has only Jest and the package.
const realSetTimeout = setTimeout;
jest.useFakeTimers();

const http = require("node:http");
const { MailFetch, MailFetchConnectionError, WaitTimeoutError } = require("mailfetch");

let server;
let mf;

beforeAll(async () => {
  server = http.createServer((request, response) => {
    if (request.url.startsWith("/v1/wait")) realSetTimeout(() => response.writeHead(204).end(), 200);
    else response.end(JSON.stringify({ domains: ["pluh.app"] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  mf = new MailFetch({ apiKey: "k", baseUrl: `http://127.0.0.1:${server.address().port}` });
});

afterAll(async () => {
  await mf.close();
  server.close();
});

test("an answer", async () => {
  expect(await mf.domains()).toEqual(["pluh.app"]);
});

test("a wait that times out", async () => {
  await expect(mf.wait("signup.kd34@pluh.app", { timeout: 500 })).rejects.toBeInstanceOf(WaitTimeoutError);
}, 20_000);

test("a connection error", async () => {
  const unused = http.createServer();
  await new Promise((resolve) => unused.listen(0, "127.0.0.1", resolve));
  const { port } = unused.address();
  await new Promise((resolve) => unused.close(resolve));
  const nobody = new MailFetch({ apiKey: "k", baseUrl: `http://127.0.0.1:${port}` });
  const error = await nobody.domains().catch((caught) => caught);
  await nobody.close();
  expect(error).toBeInstanceOf(MailFetchConnectionError);
  expect(error.message).toMatch(/ECONNREFUSED/);
}, 20_000);
