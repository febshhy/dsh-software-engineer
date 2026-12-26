import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

interface PackageJson {
  version?: unknown;
}

interface LockfileJson {
  version?: unknown;
  packages?: Record<string, { version?: unknown }>;
}

const rootDir = process.cwd();
const rootPkgPath = path.join(rootDir, "package.json");
const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, "utf8")) as PackageJson;
const version = rootPkg.version;

if (typeof version !== "string" || version.length === 0) {
  throw new Error("Root package.json is missing a valid version string.");
}

const packagesDir = path.join(rootDir, "packages");
const updatedFiles: string[] = [];

for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) {
    continue;
  }
  const pkgPath = path.join(packagesDir, entry.name, "package.json");
  if (!fs.existsSync(pkgPath)) {
    continue;
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as PackageJson;
  if (pkg.version !== version) {
    pkg.version = version;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
    updatedFiles.push(path.relative(rootDir, pkgPath));
  }
}

const lockPath = path.join(rootDir, "package-lock.json");
if (fs.existsSync(lockPath)) {
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as LockfileJson;
  let changed = false;
  if (lock.version !== version) {
    lock.version = version;
    changed = true;
  }
  const rootLockPkg = lock.packages?.[""];
  if (rootLockPkg && rootLockPkg.version !== version) {
    rootLockPkg.version = version;
    changed = true;
  }
  if (changed) {
    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n", "utf8");
    updatedFiles.push("package-lock.json");
  }
}

if (
  process.argv.includes("--stage")
  && updatedFiles.length > 0
  && fs.existsSync(path.join(rootDir, ".git"))
) {
  execFileSync("git", ["add", ...updatedFiles], { stdio: "inherit" });
}

console.log(`Synced version ${version} (${updatedFiles.length} file(s) updated).`);
