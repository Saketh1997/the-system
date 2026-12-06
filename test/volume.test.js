import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "volume-test-"));
const { quickCommand, volumeLevel } = await import("../src/phone.js");

const words = ["tablet", "tab", "phone", "laptop"];

test("volume levels: 0-10 is a ten-step scale, percent stays percent", () => {
  assert.equal(volumeLevel("four"), "40");
  assert.equal(volumeLevel("4"), "40");
  assert.equal(volumeLevel("4 out of 10"), "40");
  assert.equal(volumeLevel("ten"), "100");
  assert.equal(volumeLevel("20"), "20");
  assert.equal(volumeLevel("4 percent"), "4");
  assert.equal(volumeLevel("40%"), "40");
  assert.equal(volumeLevel("up"), "up");
});

test("spoken volume numbers are quick commands, with the device", () => {
  assert.deepEqual(quickCommand("volume four on tablet", words).args, { level: "40", device: "tablet" });
  assert.deepEqual(quickCommand("set the volume to seven", words).args, { level: "70" });
  assert.deepEqual(quickCommand("volume 40 percent", words).args, { level: "40" });
});

test("turn the music off pauses, it does not mute", () => {
  const q = quickCommand("turn music off on tablet", words);
  assert.equal(q.tool, "media_control");
  assert.equal(q.args.action, "pause");
  assert.equal(q.args.device, "tablet");
  assert.equal(quickCommand("turn off the music", words).args.action, "pause");
});
