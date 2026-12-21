import assert from "node:assert/strict";
import { test } from "node:test";
import { type SseEvent, SseParser } from "../src/sse.ts";

const SAMPLE = Buffer.from(
  ": a comment\r\n" +
    "retry: 2500\r\n\r\n" +
    'id: msg_1\nevent: message.received\ndata: {"a":\ndata: "ü✓"}\n\n' +
    "event: other.type\rdata: x\r\r" +
    "data:no space\r\n\r\n",
);

function parse(...chunks: (string | Buffer)[]): { events: SseEvent[]; parser: SseParser } {
  const parser = new SseParser();
  return { events: chunks.flatMap((chunk) => parser.feed(Buffer.from(chunk as string))), parser };
}

const event = (id: string | null, name: string, data: string) => ({ id, event: name, data });

test("a sample with every kind of line end", () => {
  const { events, parser } = parse(SAMPLE);
  assert.deepEqual(events, [
    event("msg_1", "message.received", '{"a":\n"ü✓"}'),
    event(null, "other.type", "x"),
    event(null, "message", "no space"),
  ]);
  assert.equal(parser.retry, 2500);
});

test("cut at every point, also inside a character and inside CRLF", () => {
  const whole = parse(SAMPLE).events;
  for (let cut = 1; cut < SAMPLE.length; cut++) {
    assert.deepEqual(parse(SAMPLE.subarray(0, cut), SAMPLE.subarray(cut)).events, whole, String(cut));
  }
  assert.deepEqual(parse(...Array.from(SAMPLE, (byte) => Buffer.from([byte]))).events, whole);
});

test("details", () => {
  const { events, parser } = parse("\ufeffdata: bom\n\n", "id: a\0b\ndata: nul\n\n", "retry: x\n\nid: 1\n\n");
  assert.deepEqual(events, [event(null, "message", "bom"), event(null, "message", "nul")]);
  assert.deepEqual([parser.retry, parser.hasLine], [null, true]);
  assert.deepEqual(parse("data: no end yet\n").events, []);
  assert.equal(parse().parser.hasLine, false);
  assert.equal(parse("retry: 1000\r").parser.hasLine, false); // may still become CRLF
});
