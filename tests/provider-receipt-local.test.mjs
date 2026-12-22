// #9416: the parts of the machine-local proof list that need no session: what
// the released files promise, the proof script's writer against the plugin's
// reader, the check command and the real process lookup on macOS. Admission by
// a local proof, end to end: tests/state-lock-session-start.test.mjs (#9416).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ADMISSION_CODE, CANDIDATE_SCHEMA, admissionCodeSha256, readLocalReceipts, runningClaudeBinarySha256 } from "../plugins/codex/scripts/lib/local-receipts.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const plugin = path.join(repo, "plugins/codex");
const manifest = JSON.parse(fs.readFileSync(path.join(plugin, "scripts/lib/provider-receipts.json"), "utf8"));
const python = spawnSync("python3", ["--version"]).status === 0;
const unix = { skip: process.platform === "win32" && "Windows unsupported" };
const mac = { skip: process.platform !== "darwin" && "macOS only" };
const sha = (data) => createHash("sha256").update(data).digest("hex");
const temp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "local-receipt-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("the released manifest names the proof script by its real hash and no other list folder", () => {
  assert.equal(sha(fs.readFileSync(path.join(repo, manifest.proofScript.path))), manifest.proofScript.sha256,
    "the proof script changed: a reviewer looks at it, then provider-receipts.json gets its new sha256");
  assert.equal(Object.hasOwn(manifest, "localReceiptsDir"), false, "only a proof run's own copy may set it");
});

test("the admission code is the lock and state modules with everything they import, plus the fixed hooks", () => {
  const found = new Set(["hooks/hooks.json", "scripts/lib/fenced-lock.protocol-1", "scripts/session-lifecycle-hook.mjs", "scripts/stop-review-gate-hook.mjs"]);
  const visit = (rel) => {
    if (found.has(rel)) return;
    found.add(rel);
    const source = fs.readFileSync(path.join(plugin, rel), "utf8");
    for (const [, target] of source.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) visit(path.posix.join(path.posix.dirname(rel), target));
  };
  visit("scripts/lib/state.mjs");
  visit("scripts/lib/tracked-jobs.mjs");
  assert.deepEqual([...ADMISSION_CODE].sort(), [...found].sort());
  assert.match(admissionCodeSha256(), /^[a-f0-9]{64}$/);
});

function pythonWrite(directory, receipt) {
  const code = "import importlib.util, json, sys\ns = importlib.util.spec_from_file_location('probe', sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)\nprint(m.write_local_receipt(sys.argv[2], json.loads(sys.argv[3])))";
  const r = spawnSync("python3", ["-I", "-B", "-c", code, path.join(repo, manifest.proofScript.path), directory, JSON.stringify(receipt)], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
const receiptFor = (version, binarySha256, extra = {}) => ({ schema: "codex-companion-local-receipt-v1", provider: "claude-code", version, platform: process.platform, arch: process.arch,
  receiptAdapter: "session-start-hook-success-v1", binarySha256, admissionCodeSha256: admissionCodeSha256(), proofScriptSha256: manifest.proofScript.sha256, passed: true, checks: { all: true }, ...extra });
const read = (directory, extra = {}) => readLocalReceipts({ ...extra, directory, receiptAdapter: "session-start-hook-success-v1", proofScriptSha256: manifest.proofScript.sha256 });

test("what the proof script writes is what the plugin reads; two runs give two files", { skip: unix.skip || (!python && "python3 not available") }, (t) => {
  const dir = path.join(temp(t), "new/provider-receipts");
  const file = pythonWrite(dir, receiptFor("2.9.9", "a".repeat(64), { evidence: { note: "é, not ascii" } }));
  pythonWrite(dir, receiptFor("2.9.9", "b".repeat(64)));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  fs.writeFileSync(path.join(dir, ".writing-left"), "half");
  const { receipts, unreadable } = read(dir);
  assert.equal(unreadable, null);
  assert.deepEqual(receipts.map((r) => [r.version, r.binarySha256, r.problem]).sort(), [["2.9.9", "a".repeat(64), null], ["2.9.9", "b".repeat(64), null]]);
  assert.deepEqual(read(path.join(dir, "missing")), { receipts: [], unreadable: null });
});

test("the file a proof run writes before it is green is a candidate for the plugin, never a proof", { skip: unix.skip || (!python && "python3 not available") }, (t) => {
  // The exact lines of the script, so that a change there cannot make a candidate count again.
  const source = fs.readFileSync(path.join(repo, manifest.proofScript.path), "utf8");
  assert.match(source, /write_local_receipt\(manifest\["localReceiptsDir"\], \{"schema": CANDIDATE_SCHEMA, \*\*local_receipt, "passed": False\}\)/);
  const dir = path.join(temp(t), "receipts");
  pythonWrite(dir, receiptFor("2.9.9", "a".repeat(64), { schema: CANDIDATE_SCHEMA, passed: false, checks: undefined }));
  assert.match(read(dir).receipts[0].problem, /candidate of a proof run/);
  assert.equal(read(dir, { candidates: true }).receipts[0].problem, null);
});

test("the proof script refuses to write a local receipt when it is not the released one", { skip: mac.skip || (process.arch !== "arm64" && "arm64 only") || (!python && "python3 not available") }, (t) => {
  // Everything up to the check, with a stand-in for Claude; a session never starts.
  const root = temp(t), script = path.join(root, manifest.proofScript.path), claude = path.join(root, "claude");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.cpSync(plugin, path.join(root, "plugins/codex"), { recursive: true });
  fs.writeFileSync(script, fs.readFileSync(path.join(repo, manifest.proofScript.path), "utf8") + "# changed\n");
  fs.writeFileSync(claude, "#!/bin/sh\necho '2.9.9 (Claude Code)'\n", { mode: 0o755 });
  const git = (...args) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: root }).status, 0);
  git("init", "-q"); git("add", "plugins", "tests"); git("commit", "-qm", "fixture");
  const r = spawnSync("python3", ["-B", script, "--expect-version", "2.9.9", "--local-receipt", "--claude", claude], { encoding: "utf8", env: { ...process.env, HOME: root } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not the released proof script/);
  assert.equal(fs.existsSync(path.join(root, ".codex-companion")), false);
});

test("the check command answers with the plugin's own rules", { skip: unix.skip || (!python && "python3 not available") }, (t) => {
  const home = temp(t), claude = path.join(home, "claude");
  const check = (...args) => {
    const r = spawnSync(process.execPath, [path.join(plugin, "scripts/provider-receipt.mjs"), ...args], { encoding: "utf8", env: { ...process.env, HOME: home, NODE_OPTIONS: "" } });
    return { status: r.status, ...JSON.parse(r.stdout) };
  };
  fs.writeFileSync(claude, "#!/bin/sh\necho '2.9.9 (Claude Code)'\n", { mode: 0o755 });
  fs.symlinkSync(claude, path.join(home, "link"));
  const before = check("check", "--claude", path.join(home, "link"));
  assert.equal(before.version, "2.9.9");
  assert.equal(before.binarySha256, sha(fs.readFileSync(claude)));
  assert.equal(before.receiptsDir, path.join(home, ".codex-companion/provider-receipts"));
  if (process.platform === "darwin") {
    assert.deepEqual([before.status, before.admitted, before.by], [1, false, null]);
    pythonWrite(before.receiptsDir, receiptFor("2.9.9", before.binarySha256));
    const after = check("check", "--claude", claude);
    assert.deepEqual([after.status, after.admitted, after.by], [0, true, "local"]);
    fs.appendFileSync(claude, "# another binary\n");
    const other = check("check", "--claude", claude);
    assert.deepEqual([other.status, other.admitted], [1, false]);
    assert.match(other.reason, /another binary/);
  } else assert.deepEqual([before.status, before.admitted, before.by], [0, true, null]);
  assert.equal(check("check", "--claude", path.join(home, "missing")).status, 2);
  assert.equal(check("other").status, 2);
});

test("the running binary is the first ancestor that is not a shell, by its real file", mac, () => {
  const url = JSON.stringify(new URL("../plugins/codex/scripts/lib/local-receipts.mjs", import.meta.url).href);
  const code = `process.stdout.write(String((await import(${url})).runningClaudeBinarySha256()))`;
  const expected = sha(fs.readFileSync(fs.realpathSync(process.execPath)));
  const env = { ...process.env, NODE_OPTIONS: "", CODE: code, NODE: process.execPath };
  assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env }).stdout, expected);
  // The trailing command keeps the shell between the two processes.
  assert.equal(spawnSync("/bin/sh", ["-c", '"$NODE" --input-type=module -e "$CODE"; true'], { encoding: "utf8", env }).stdout, expected);
});

test("a running binary under a non-ASCII path is identified without a UTF-8 locale", mac, async (t) => {
  const dir = path.join(temp(t), "José"), binary = path.join(dir, "claude"), saved = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL };
  fs.mkdirSync(dir);
  fs.copyFileSync("/bin/sleep", binary);
  fs.chmodSync(binary, 0o755);
  const child = spawn(binary, ["60"], { stdio: "ignore" });
  t.after(() => { child.kill(); for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  delete process.env.LANG;
  process.env.LC_ALL = "C";
  assert.equal(runningClaudeBinarySha256(child.pid), sha(fs.readFileSync(binary)));
});
