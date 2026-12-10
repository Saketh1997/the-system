// "Optimus, transform" swaps the brain between Qwen (local) and Claude, and the choice is remembered.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "transform-test-"));
process.env.SKILLS_FILE = path.resolve("config/skills.json");
process.env.OLLAMA_URL = process.env.OLLAMA_URL || "http://ollama.invalid:11434";
delete process.env.OPTIMUS_BACKEND;
const { transformTarget, backend } = await import("../src/optimus.js");
const store = await import("../src/db.js");

test("the bare command flips the current brain", () => {
  for (const said of ["Optimus, transform", "optimus transform.", "Transform!", "Hey Optimus, transform", "  transform  "]) {
    assert.equal(transformTarget(said, "qwen"), "claude", said);
    assert.equal(transformTarget(said, "claude"), "qwen", said);
  }
});

test("a named target is picked whatever runs now", () => {
  assert.equal(transformTarget("Optimus, transform to Claude", "claude"), "claude");
  assert.equal(transformTarget("transform into the local model", "claude"), "qwen");
  assert.equal(transformTarget("Optimus transform back to Qwen", "claude"), "qwen");
  assert.equal(transformTarget("transform to when", "claude"), "qwen"); // speech mishears Qwen
  assert.equal(transformTarget("transform to cloud", "qwen"), "claude");
});

test("transform inside a sentence is a normal question", () => {
  for (const said of ["how do I transform this equation", "transform the list into a table", "Optimus, what is a Fourier transform", "transformers"]) {
    assert.equal(transformTarget(said, "qwen"), null, said);
  }
});

test("the choice is stored and read back", () => {
  assert.equal(backend(), "qwen"); // default with a local model configured
  store.setMeta("optimus_backend", "claude");
  assert.equal(backend(), "claude");
  store.setMeta("optimus_backend", "qwen");
  assert.equal(backend(), "qwen");
});
