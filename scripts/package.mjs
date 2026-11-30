#!/usr/bin/env node
// Wraps `dbx-plugin package .` so the two things that always get forgotten
// happen first: the structural check, and a readable summary of the artifact.
import { spawnSync } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const check = spawnSync(process.execPath, [join(root, "scripts", "check-manifest.mjs")], { stdio: "inherit" });
if (check.status !== 0) {
  console.error("refusing to package: manifest check failed");
  process.exit(check.status ?? 1);
}

const build = spawnSync("dbx-plugin", ["package", "."], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
if (build.error) {
  console.error(`could not run dbx-plugin: ${build.error.message}`);
  console.error("build it from the dbx repo (cargo build -p dbx-plugin) or put it on PATH");
  process.exit(1);
}
if (build.status !== 0) process.exit(build.status ?? 1);

const dist = join(root, "dist");
const files = (await readdir(dist)).filter((name) => name.endsWith(".dbxp") || name.endsWith(".json"));
for (const name of files) {
  const info = await stat(join(dist, name));
  console.log(`  ${name}  ${(info.size / 1024).toFixed(1)} KiB`);
}
