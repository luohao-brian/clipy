#!/usr/bin/env node
// The local build pins the provider and the installed local CLI, without a package fallback.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const read = (file) => readFileSync(new URL(file, root), "utf8");
const marketplace = JSON.parse(read(".claude-plugin/marketplace.json"));
assert.deepEqual(marketplace.plugins.map((p) => p.name).sort(), ["record", "watch"]);
const forbidden = /\bnpx\b|\bnpm\s+(?:i|install|exec)\b|@clipy\/cli|https?:\/\/|clipy\.online|--sync|clipy (?:login|setup|upload|update|share)\b/i;
assert.doesNotMatch(JSON.stringify(marketplace), forbidden);
for (const { name, source } of marketplace.plugins) {
  const manifest = read(source + "/.claude-plugin/plugin.json");
  assert.doesNotMatch(manifest, forbidden);
  assert.equal(JSON.parse(manifest).network, undefined);
  assert.equal(JSON.parse(manifest).hooks, undefined);
}
for (const path of ["watch", "record", "clipy-record"]) {
  assert.equal(existsSync(fileURLToPath(new URL("plugins/" + path + "/hooks/hooks.json", root))), false);
}
for (const f of ["watch/skills/watch/SKILL.md", "record/skills/record/SKILL.md", "gemini-watch/commands/watch.toml"]) {
  const skill = read("plugins/" + f);
  assert.match(skill, /clipy doctor --json/);
  assert.match(skill, /-local\./);
  assert.match(skill, /ark-agent-plan/);
  assert.match(skill, /ark-api/);
  assert.match(skill, /clipy context read/);
  assert.doesNotMatch(skill, forbidden);
}
console.log("Clipy Local · 本地 CLI 和方舟双通道检查通过");
