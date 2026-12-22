#!/usr/bin/env node
// Says whether this plugin admits a Claude Code binary, by the same code that
// decides it for a session. For people and for tools that switch the version.
//   node provider-receipt.mjs check [--claude <path>]     (default: claude on PATH)
// Prints one JSON object. Exit 0 admitted, 1 not admitted, 2 not checked.
// It reads only; the proof script is the one writer of the local list.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { admissionCodeSha256, fileSha256 } from "./lib/local-receipts.mjs";
import { admissionSources, providerAdmission } from "./lib/session-admission.mjs";

const USAGE = "Usage: node provider-receipt.mjs check [--claude <path>]";

function resolveClaude(requested) {
  if (requested.includes(path.sep)) return fs.realpathSync(requested);
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const candidate = path.join(dir || ".", requested);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate);
    } catch { /* not here */ }
  }
  throw new Error(`${requested} is not on PATH`);
}

function check(requested) {
  const claude = resolveClaude(requested);
  // Asking for the version must not start an update of the shared install (#9458).
  const said = execFileSync(claude, ["--version"], { encoding: "utf8", timeout: 60000, env: { ...process.env, DISABLE_AUTOUPDATER: "1" } });
  const version = /^\d+\.\d+\.\d+(?=\s|$)/.exec(said.trim())?.[0];
  if (!version) throw new Error(`${claude} --version gave no version`);
  const fd = fs.openSync(claude, "r");
  let binarySha256;
  try { binarySha256 = fileSha256(fd); } finally { fs.closeSync(fd); }
  const answer = process.platform === "darwin" ? providerAdmission(version, binarySha256)
    : { admitted: true, by: null, reason: "only macOS sessions need a receipt proof" };
  return { claude, version, platform: process.platform, arch: process.arch, binarySha256, ...answer,
    admissionCodeSha256: admissionCodeSha256(), ...admissionSources() };
}

try {
  const [command, flag, value, ...rest] = process.argv.slice(2);
  if (command !== "check" || rest.length || (flag !== undefined && (flag !== "--claude" || !value))) throw new Error(USAGE);
  const result = check(value ?? "claude");
  console.log(JSON.stringify(result));
  process.exitCode = result.admitted ? 0 : 1;
} catch (error) {
  console.log(JSON.stringify({ admitted: null, error: error.message }));
  process.exitCode = 2;
}
