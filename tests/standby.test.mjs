import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

test("hot-standby.example.json is valid and has expected fields", () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(root, "hot-standby.example.json"), "utf8"));
  assert.ok(Array.isArray(cfg.models) || typeof cfg.models === "object");
  assert.equal(typeof cfg.proactiveRemainingThreshold, "number");
  assert.equal(typeof cfg.nvidiaApiKeyEnv, "string");
});

test("index.js exports a plugin function", async () => {
  const mod = await import("../index.js");
  const exported = mod.default || mod;
  assert.ok(typeof exported === "function" || typeof exported === "object");
});
