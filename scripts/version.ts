// Sets the version in package.json and src/product.ts, and prints it.
// bun scripts/version.ts patch|minor|major|<x.y.z>
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..");
const PKG = path.join(ROOT, "package.json");
const PRODUCT = path.join(ROOT, "src/product.ts");
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

const arg = process.argv[2] ?? "";
const current = JSON.parse(readFileSync(PKG, "utf8")).version as string;
const [, maj, min, pat] = (current.match(SEMVER) ?? []).map(Number);
if (maj === undefined) throw new Error(`package.json has version ${current}, not x.y.z`);

const next =
  arg === "major" ? `${maj + 1}.0.0`
  : arg === "minor" ? `${maj}.${min + 1}.0`
  : arg === "patch" ? `${maj}.${min}.${pat + 1}`
  : SEMVER.test(arg) ? arg
  : null;
if (!next) throw new Error(`expected patch, minor, major or x.y.z, got "${arg}"`);
if (next === current) throw new Error(`already at ${current}`);

function replaceOnce(file: string, pattern: RegExp, value: string) {
  const text = readFileSync(file, "utf8");
  if ((text.match(new RegExp(pattern, "g")) ?? []).length !== 1) throw new Error(`expected one version in ${file}`);
  writeFileSync(file, text.replace(pattern, value));
}
replaceOnce(PKG, /"version": "[^"]*"/, `"version": "${next}"`);
replaceOnce(PRODUCT, /export const VERSION = "[^"]*";/, `export const VERSION = "${next}";`);
console.log(next);
