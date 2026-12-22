// The machine-local proof list (#9416): Claude Code binaries that passed the
// native receipt proof on this machine, next to the reviewed
// provider-receipts.json in the plugin. Only a green run of the released proof
// script (tests/fenced-lock/macos-d-pty-probe.py --local-receipt) writes here.
//
// One file per green run. Its name ends in the sha256 of its own bytes, so a
// file edited by hand no longer matches its name and counts for nothing. That
// guards against mistakes, not against forgery: whoever runs as this user can
// write a matching file, and could read any signing key as well.
//
// A receipt holds for exactly one binary, one state of the admission code
// below and one released proof script; a change in any of them lapses it.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LOCAL_RECEIPT_SCHEMA = "codex-companion-local-receipt-v1";
// What a proof run puts in its own fixture before it has proven anything, so
// that the plugin copy under test admits the binary. A red or killed run leaves
// it behind; outside such a copy it is never a proof.
export const CANDIDATE_SCHEMA = "codex-companion-local-receipt-candidate-v1";
const PLUGIN_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const HEX64 = /^[a-f0-9]{64}$/;
const FILE_NAME = /^claude-code-(\d+\.\d+\.\d+)-([a-z0-9]+)-([a-z0-9]+)-([a-f0-9]{64})\.json$/;
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const ANCESTORS_MAX = 4;
// Without a UTF-8 locale lsof prints a non-ASCII path as \\x escapes.
const query = (bin, args) => execFileSync(bin, args, { encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "en_US.UTF-8" } });
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

// What decides on admission: the lock, the state module and everything they
// import, the job publication the proof exercises, and the fixed hooks. Left
// out on purpose: provider-receipts.json (a new released version must not lapse
// the others) and the broker, app-server and review code the hooks also load.
// tests/provider-receipt-local.test.mjs checks this list against the imports.
export const ADMISSION_CODE = [
  "hooks/hooks.json",
  "scripts/lib/claude-session-transfer.mjs",
  "scripts/lib/fenced-lock.mjs",
  "scripts/lib/fenced-lock.protocol-1",
  "scripts/lib/fs.mjs",
  "scripts/lib/git.mjs",
  "scripts/lib/job-status.mjs",
  "scripts/lib/local-receipts.mjs",
  "scripts/lib/process.mjs",
  "scripts/lib/seal-wait.mjs",
  "scripts/lib/session-admission.mjs",
  "scripts/lib/state.mjs",
  "scripts/lib/stderr-writer.mjs",
  "scripts/lib/tracked-jobs.mjs",
  "scripts/lib/workspace.mjs",
  "scripts/session-lifecycle-hook.mjs",
  "scripts/stop-review-gate-hook.mjs"
];

let codeHash = null;
export function admissionCodeSha256() {
  codeHash ??= sha256(ADMISSION_CODE.map((rel) => `${rel} ${sha256(fs.readFileSync(path.join(PLUGIN_ROOT, rel)))}\n`).join(""));
  return codeHash;
}

export function localReceiptsDir() {
  return path.join(os.homedir(), ".codex-companion", "provider-receipts");
}

function readReceiptFile(file, nameHash) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error("not a regular file");
    if (st.uid !== process.getuid() || (st.mode & 0o022) !== 0) throw new Error("another user can write it");
    const bytes = fs.readFileSync(fd);
    if (sha256(bytes) !== nameHash) throw new Error("its content is not what the proof run wrote");
    return JSON.parse(bytes.toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

// Every receipt for this platform, each with problem null (it counts) or the
// reason it does not. A bad file affects only itself. A missing folder is an
// empty list; an unreadable one is an empty list with a reason.
// candidates: true only in the plugin copy of a proof run; it then reads
// candidates and nothing else.
export function readLocalReceipts({ directory, receiptAdapter, proofScriptSha256, candidates = false }) {
  let names;
  try {
    names = fs.readdirSync(directory).sort();
  } catch (error) {
    return { receipts: [], unreadable: error.code === "ENOENT" ? null : `${directory} cannot be read (${error.code ?? error.message})` };
  }
  const receipts = [];
  for (const name of names) {
    const [, version, platform, arch, nameHash] = FILE_NAME.exec(name) ?? [];
    if (!version || platform !== process.platform || arch !== process.arch) continue;
    const file = path.join(directory, name);
    const row = { file, version, binarySha256: null, problem: null };
    receipts.push(row);
    try {
      const r = readReceiptFile(file, nameHash);
      if (!candidates && r?.schema === CANDIDATE_SCHEMA) throw new Error("it is the candidate of a proof run, not a finished proof");
      if (r?.schema !== (candidates ? CANDIDATE_SCHEMA : LOCAL_RECEIPT_SCHEMA) || r.provider !== "claude-code" || r.version !== version || r.platform !== platform || r.arch !== arch ||
        r.receiptAdapter !== receiptAdapter || ![r.binarySha256, r.admissionCodeSha256, r.proofScriptSha256].every((h) => typeof h === "string" && HEX64.test(h))) throw new Error("malformed");
      const checks = Object.values(r.checks ?? {});
      if (!candidates && (r.passed !== true || checks.length === 0 || !checks.every((ok) => ok === true))) throw new Error("its proof run was not green");
      row.binarySha256 = r.binarySha256;
      if (r.admissionCodeSha256 !== admissionCodeSha256()) row.problem = "lapsed: the plugin's admission code changed since that proof";
      else if (r.proofScriptSha256 !== proofScriptSha256) row.problem = "lapsed: the released proof script is another one than that proof used";
    } catch (error) {
      row.problem = `refused: ${error.message}`;
    }
  }
  return { receipts, unreadable: null };
}

export function fileSha256(fd) {
  const digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
  for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) digest.update(buffer.subarray(0, n));
  return digest.digest("hex");
}

// The sha256 of the Claude binary this hook runs under: the first ancestor that
// is not a shell. lsof names the file the process really has mapped, with its
// device and inode; ps gives the path it was started by, which can be a launcher
// symlink that already points to a newer version. Null when it cannot be
// established (the file was replaced, lsof refused): then nothing is admitted.
// Also null for a file that needs no hash; needsHash gets its real path.
export function runningClaudeBinarySha256(startPid = process.ppid, needsHash = () => true) {
  try {
    let pid = startPid;
    for (let step = 0; step < ANCESTORS_MAX && pid > 1; step += 1) {
      const out = query("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-d", "txt", "-F", "fDin"]);
      const [, dev, ino, file] = /^ftxt\nD(0x[0-9a-f]+)\ni(\d+)\nn(\/.*)$/m.exec(out) ?? [];
      if (!file) return null;
      if (!SHELLS.has(path.basename(file))) {
        if (!needsHash(file)) return null;
        const fd = fs.openSync(file, "r");
        try {
          const st = fs.fstatSync(fd, { bigint: true });
          return st.dev === BigInt(dev) && st.ino === BigInt(ino) ? fileSha256(fd) : null;
        } finally {
          fs.closeSync(fd);
        }
      }
      pid = Number(query("/bin/ps", ["-p", String(pid), "-o", "ppid="]).trim());
    }
  } catch {
    // Unknown binary; the caller refuses.
  }
  return null;
}
