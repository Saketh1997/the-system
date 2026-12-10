// Robot voice clips (src/voice.js): a link per reply, fetched once, failures surface to the route.
// VOICE_TEST_URL=http://127.0.0.1:8790 also runs one real conversion against the voice service.
import test from "node:test";
import assert from "node:assert/strict";

if (process.env.VOICE_TEST_URL) process.env.VOICE_URL = process.env.VOICE_TEST_URL;
else delete process.env.VOICE_URL;
const { startSpeech, getSpeech, VOICE_URL } = await import("../src/voice.js");
const idOf = (link) => link.split("/").pop();

test("a clip is served once, then gone", async () => {
  const link = startSpeech("hello", async (t) => Buffer.from(`audio:${t}`));
  assert.match(link, /^\/api\/optimus\/audio\/[0-9a-f-]{36}$/);
  assert.equal(String(await getSpeech(idOf(link))), "audio:hello");
  assert.equal(await getSpeech(idOf(link)), null);
});

test("unknown ids give null", async () => {
  assert.equal(await getSpeech("nope"), null);
});

test("a failed conversion throws on fetch", async () => {
  const link = startSpeech("hello", async () => { throw new Error("gpu on fire"); });
  await assert.rejects(getSpeech(idOf(link)), /gpu on fire/);
});

test("empty text gives no link", () => {
  assert.equal(startSpeech("   ", async () => Buffer.from("x")), null);
});

test("no VOICE_URL: no link from the real converter", { skip: !!VOICE_URL }, () => {
  assert.equal(startSpeech("hello"), null);
});

test("live: the voice service returns Ogg audio", { skip: !VOICE_URL }, async () => {
  const link = startSpeech("Optimus online.");
  const buf = await getSpeech(idOf(link));
  assert.equal(buf.subarray(0, 4).toString(), "OggS");
  assert.ok(buf.length > 2000);
});
