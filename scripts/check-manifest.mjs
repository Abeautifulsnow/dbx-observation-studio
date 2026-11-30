#!/usr/bin/env node
// Structural check: the manifest must agree with what the package actually
// ships. Run before every package; cheap enough to sit in CI and pre-commit.
import { access, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = async (name) => JSON.parse(await readFile(join(root, name), "utf8"));
const exists = async (path) => {
  try {
    await access(join(root, path));
    return true;
  } catch {
    return false;
  }
};

let failed = 0;
const ok = (message) => console.log(`  ok   ${message}`);
const fail = (message) => {
  failed += 1;
  console.error(`  FAIL ${message}`);
};

const manifest = await read("manifest.json");
const store = await read(".dbx-store.json");
const pkg = await read("package.json");

for (const field of ["manifest_version", "id", "name", "version", "publisher", "engines"]) {
  if (manifest[field] === undefined) fail(`manifest is missing "${field}"`);
}
ok("manifest has the required identity fields");

if (manifest.version !== pkg.version) fail(`version drift: manifest ${manifest.version} vs package.json ${pkg.version}`);
else ok(`version is ${manifest.version} in both manifest and package.json`);

if (!(await exists(manifest.icon))) fail(`icon not found: ${manifest.icon}`);
else ok(`icon ships: ${manifest.icon}`);

const entry = manifest.entrypoints?.ui?.entry ?? "ui/index.html";
if (!(await exists(entry))) {
  fail(`ui entry not found: ${entry}`);
} else {
  const html = await readFile(join(root, entry), "utf8");
  const scripts = html.match(/<script\b/g) ?? [];
  if (scripts.length !== 1) fail(`ui entry must contain exactly one <script>, found ${scripts.length}`);
  else ok("ui entry has exactly one inline script");
  if (/https?:\/\/[^"']+\.(js|css|woff2?)/i.test(html)) fail("ui entry references a remote asset");
  else ok("ui entry loads no remote assets");
}

const allowed = ["host.observe:queries", "host.observe:connections", "host.observe:ai", "host.observe:transfers", "host.observe:plugins"];
const permissions = manifest.permissions ?? [];
const unexpected = permissions.filter((permission) => !allowed.includes(permission));
if (unexpected.length) fail(`unexpected permission: ${unexpected.join(", ")}`);
else ok(`permissions stay inside host.observe:* (${permissions.length})`);

if (permissions.join() !== (store.permissions ?? []).join()) fail("store permissions differ from manifest permissions");
else ok("store permissions match the manifest");

for (const contribution of manifest.contributions ?? []) {
  if (!String(contribution.id).startsWith(`${manifest.id}.`)) fail(`contribution id should be namespaced: ${contribution.id}`);
}
ok("contribution ids are namespaced");

if (manifest.localizations?.["zh-CN"]?.name === undefined) fail("missing zh-CN localization");
else ok("zh-CN localization present");

console.log(failed ? `\n${failed} check(s) failed` : "\nmanifest and package agree");
process.exitCode = failed ? 1 : 0;
