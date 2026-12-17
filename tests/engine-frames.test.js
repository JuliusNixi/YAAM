const test = require("node:test");
const assert = require("node:assert/strict");
const {PassThrough} = require("node:stream");
const {readFrames} = require("../src/main/engine-frames");

test("editor frames preserve binary text across every packet boundary and keep the next reply intact", () => {
  const stream = new PassThrough();
  const replies = [];
  readFrames(stream, reply => replies.push(reply), error => { throw error; });
  const value = "prima\n\u0000🧠\r\n界";
  const bytes = Buffer.from(value, "utf16le");
  const packet = Buffer.concat([
    Buffer.from(JSON.stringify({id: 1, result: {}, bodyBytes: bytes.length, bodyEncoding: "utf16le"}) + "\n"),
    bytes, Buffer.from('{"id":2,"result":{},"bodyBytes":0,"bodyEncoding":"latin1"}\n{"id":3,"result":"ok"}\n'),
  ]);
  for (const byte of packet) stream.write(Buffer.from([byte]));
  stream.end();
  assert.deepEqual(replies.map(reply => reply.result), [{content:value}, {content:""}, "ok"]);
});

test("worker JSON replies have independently transferable buffers", () => {
  const stream = new PassThrough(), replies = [];
  readFrames(stream, reply => replies.push(reply), error => { throw error; });
  const value = {text: "Città\n界🙂"}, data = Buffer.from(JSON.stringify(value));
  const header = Buffer.from(JSON.stringify({id: 7, bodyBytes: data.length, bodyEncoding: "json"}) + "\n");
  for (const byte of Buffer.concat([header, data])) stream.write(Buffer.from([byte]));
  const bytes = replies[0].result;
  const transferred = structuredClone(bytes.buffer, {transfer: [bytes.buffer]});
  assert.deepEqual(JSON.parse(Buffer.from(transferred)), value);
  assert.equal(bytes.buffer.byteLength, 0);
});
