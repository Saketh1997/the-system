import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "updates-test-"));
process.env.DATA_DIR = tmp;
process.env.DIST_DIR = path.join(tmp, "dist");
const fleet = await import("../src/fleet.js");
const { quickCommand } = await import("../src/phone.js");

test("version compare", () => {
  assert.equal(fleet.newer("1.10", "1.9"), true);
  assert.equal(fleet.newer("1.1", "1.1"), false);
  assert.equal(fleet.newer("1.0", "1.1"), false);
});

test("agents get the newer script, never an older or the same one", () => {
  const up = fleet.agentUpdate("windows-agent 1.0");
  assert.ok(up && up.version === "1.1" && up.sha256.length === 64 && up.file.length > 1000);
  assert.equal(fleet.agentUpdate("windows-agent 1.1"), null);
  assert.equal(fleet.agentUpdate("windows-agent 9.0"), null);
  assert.equal(fleet.agentUpdate("linux-agent 1.0")?.version, "1.1");
  assert.equal(fleet.agentUpdate("3.8.0"), null);
});

test("app build info comes from dist/app.json only when the APK is there", () => {
  assert.equal(fleet.appLatest(), null);
  fs.mkdirSync(process.env.DIST_DIR);
  fs.writeFileSync(path.join(process.env.DIST_DIR, "app.json"), JSON.stringify({ versionCode: 26, versionName: "3.9.0" }));
  assert.equal(fleet.appLatest(), null);
  fs.writeFileSync(path.join(process.env.DIST_DIR, "the-system.apk"), "x");
  assert.equal(fleet.appLatest().versionCode, 26);
});

test("screen on and off", () => {
  const w = ["tablet", "tab", "phone"];
  assert.deepEqual(quickCommand("turn the screen off on the tablet", w).args, { action: "lock", device: "tablet" });
  assert.deepEqual(quickCommand("screen on on tablet", w).args, { action: "wake", device: "tablet" });
  assert.deepEqual(quickCommand("turn on the screen", w).args, { action: "wake" });
  assert.deepEqual(quickCommand("lock the tablet", w).args, { action: "lock", device: "tablet" });
});
