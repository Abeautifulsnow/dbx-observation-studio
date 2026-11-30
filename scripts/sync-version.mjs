#!/usr/bin/env node
// manifest.json is the single source of truth for the version; everything else
// follows it. Usage: node scripts/sync-version.mjs [new-version]
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = join(root, "manifest.json");
const packagePath = join(root, "package.json");

const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const next = process.argv[2];

if (next) {
  if (!/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(next)) {
    console.error(`not a semver version: ${next}`);
    process.exit(1);
  }
  manifest.version = next;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

const pkg = JSON.parse(await readFile(packagePath, "utf8"));
pkg.version = manifest.version;
await writeFile(packagePath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");

console.log(`version ${manifest.version} -> manifest.json, package.json`);
console.log("remember to add a .dbx-store.json releaseNotes entry for the store card");
