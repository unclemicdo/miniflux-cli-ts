#!/usr/bin/env node
/**
 * npm always packs root README* files, so locale GitHub READMEs must be
 * moved out of the package root for `npm pack` / `npm publish`.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const stash = join(root, ".locale-readmes");
const files = ["README.es.md", "README.fr.md", "README.zh-CN.md", "README.zh-TW.md"];

const action = process.argv[2];
if (action !== "hide" && action !== "restore") {
  throw new Error("usage: node scripts/locale-readmes.mjs hide|restore");
}

if (action === "hide") {
  mkdirSync(stash, { recursive: true });
  for (const name of files) {
    const from = join(root, name);
    const to = join(stash, name);
    if (existsSync(from)) renameSync(from, to);
  }
  process.exit(0);
}

for (const name of files) {
  const from = join(stash, name);
  const to = join(root, name);
  if (existsSync(from)) renameSync(from, to);
}
if (existsSync(stash) && readdirSync(stash).length === 0) {
  rmdirSync(stash);
}
