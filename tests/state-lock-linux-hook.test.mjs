// #5111: on Linux the SessionStart hook, which runs outside Claude's sandbox,
// seals the state lock of the working folder, so that the first Codex command
// inside the sandbox (its own PID namespace) can take it. Real hook and
// companion processes and a real nested PID namespace: bubblewrap when it is
// installed, unshare(1) otherwise. The scan sees only the processes a test
// exposes (scan-scope.mjs), so other sessions on the machine play no part.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

import { scenario } from "./fenced-lock/scenario.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";

const local = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const HOOK = local("../plugins/codex/scripts/session-lifecycle-hook.mjs");
const COMPANION = local("../plugins/codex/scripts/codex-companion.mjs");
const SCAN_SCOPE = `--import=${local("./fenced-lock/scan-scope.mjs")}`;

const works = ([command, ...args]) => spawnSync(command, [...args, "true"]).status === 0;
const BWRAP = ["bwrap", "--dev-bind", "/", "/"];
const NESTED = [
  [...BWRAP, "--unshare-pid", "--proc", "/proc"],
  ["unshare", "-r", "-p", "-f", "--mount-proc"]
].find((prefix) => process.platform === "linux" && works(prefix)) ?? null;

const linux = { skip: process.platform !== "linux" && "Linux only" };
const nested = { skip: linux.skip || (!NESTED && "neither bwrap nor unshare gives a PID namespace here") };

// A new working folder: nothing in the plugin data yet.
function folder(t, { repo = true } = {}) {
  const s = scenario(t);
  if (repo) assert.equal(spawnSync("git", ["init", "-q", s.workspace]).status, 0);
  process.env.CLAUDE_PLUGIN_DATA = s.pluginData;
  const stateDir = resolveStateDir(s.workspace);
  const fence = path.join(stateDir, "state.lock");
  const envFile = path.join(s.root, "claude-env.sh");
  const record = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(fence, "fence.json"), "utf8"));
    } catch {
      return null;
    }
  };
  const hook = (prefix = [], { env = {}, input = { cwd: s.workspace } } = {}) => new Promise((resolve, reject) => {
    const [command, ...args] = [...prefix, process.execPath, SCAN_SCOPE, HOOK, "SessionStart"];
    const started = performance.now();
    const child = spawn(command, args, { cwd: s.workspace, env: s.childEnv({ CLAUDE_ENV_FILE: envFile, ...env }) });
    if (prefix.length === 0) s.expose(child.pid); // hooks that start at once see each other, as on a real machine
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr, ms: performance.now() - started }));
    child.stdin.end(JSON.stringify({ hook_event_name: "SessionStart", source: "startup", session_id: "s5111", ...input }));
  });
  const sandboxedSetup = () => {
    const [command, ...args] = [...NESTED, process.execPath, SCAN_SCOPE, COMPANION, "setup", "--enable-review-gate", "--json"];
    return spawnSync(command, args, { cwd: s.workspace, env: s.childEnv(), encoding: "utf8" });
  };
  return { ...s, stateDir, fence, envFile, record, hook, sandboxedSetup };
}

// Every outcome: the session starts, the exports are there, stdout (which
// Claude would give to the model) stays empty.
function sessionGoesOn(f, run) {
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "");
  assert.match(fs.readFileSync(f.envFile, "utf8"), /^export CODEX_COMPANION_SESSION_ID='s5111'$/m);
}

function sealedFromInit(f) {
  const record = f.record();
  assert.ok(record?.sealedAt, `not sealed: ${JSON.stringify(record)}`);
  assert.equal(record.verdict, "initial");
  assert.equal(record.declaration, null);
}

function notSealed(f, run, reason) {
  sessionGoesOn(f, run);
  assert.match(run.stderr, /state lock .* was not sealed/);
  assert.match(run.stderr, reason);
  assert.equal(run.stderr.trimEnd().split("\n").length, 1, run.stderr);
  assert.equal(f.record()?.sealedAt ?? null, null);
}

for (const repo of [true, false]) {
  test(`#5111: the first Codex command in a new folder ${repo ? "with" : "without"} a repository works inside the sandbox after the hook`, nested, async (t) => {
    const f = folder(t, { repo });
    const run = await f.hook();
    sessionGoesOn(f, run);
    const setup = f.sandboxedSetup();
    assert.equal(setup.status, 0, setup.stderr);
    assert.equal(JSON.parse(setup.stdout).reviewGateEnabled, true);
    assert.equal(run.stderr, "");
    sealedFromInit(f);
  });
}

test("#5111: the hook changes nothing on a sealed fence and does not wait for its holder", linux, async (t) => {
  const f = folder(t);
  await f.hook();
  sealedFromInit(f);
  const files = () => fs.readdirSync(f.fence).sort().map((name) => {
    const file = path.join(f.fence, name);
    return [name, fs.statSync(file).mtimeMs, fs.readFileSync(file, "utf8")];
  });
  const before = files();
  await holdAuthority(t, f);
  const run = await f.hook();
  sessionGoesOn(f, run);
  assert.equal(run.stderr, "");
  assert.deepEqual(files(), before);
});

test("#5111: sessions that start at once all go on, and the fence is sealed", linux, async (t) => {
  const f = folder(t);
  const runs = await Promise.all(Array.from({ length: 4 }, () => f.hook()));
  for (const run of runs) sessionGoesOn(f, run);
  sealedFromInit(f);
  assert.deepEqual(fs.readdirSync(f.stateDir).filter((name) => name.includes(".prep-")), []);
});

test("#5111: a read-only working folder is sealed; read-only plugin data is logged", { skip: linux.skip || (!works(BWRAP) && "bwrap not available") }, async (t) => {
  const f = folder(t);
  const readOnly = (dir) => [...BWRAP, "--ro-bind", dir, dir];
  fs.mkdirSync(f.pluginData);
  // Node reports a recursive mkdir on a read-only mount as ENOENT.
  notSealed(f, await f.hook(readOnly(f.pluginData)), /(EROFS|ENOENT).*mkdir/);
  assert.deepEqual(fs.readdirSync(f.pluginData), []);
  sessionGoesOn(f, await f.hook(readOnly(f.workspace)));
  sealedFromInit(f);
});

test("#5111: a hook in a nested PID namespace leaves no fence; the next one outside seals", nested, async (t) => {
  const f = folder(t);
  notSealed(f, await f.hook(NESTED), /nested/);
  assert.equal(fs.existsSync(f.stateDir), false);
  sessionGoesOn(f, await f.hook());
  sealedFromInit(f);
  const run = await f.hook(NESTED);
  sessionGoesOn(f, run);
  assert.equal(run.stderr, "", "nothing to report on a sealed fence");
});

test("#5111: a held lock is not passed: the hook gives up soon and leaves no fence", linux, async (t) => {
  const f = folder(t);
  fs.mkdirSync(f.stateDir, { recursive: true });
  const release = await holdAuthority(t, f);
  const run = await f.hook();
  notSealed(f, run, /held by another process/);
  assert.ok(run.ms < 5_000, `took ${run.ms} ms`);
  assert.equal(fs.existsSync(f.fence), false);
  await release();
  sessionGoesOn(f, await f.hook());
  sealedFromInit(f);
});

test("#5111: a live old plugin process still holds the seal", linux, async (t) => {
  const f = folder(t);
  const old = spawn("sh", ["-c", "sleep 60; :", "/plugin/scripts/codex-companion.mjs", "task-worker"], { stdio: "ignore", detached: true });
  const exit = new Promise((resolve) => old.once("exit", resolve));
  const stop = async () => {
    if (old.exitCode === null && old.signalCode === null) process.kill(-old.pid, "SIGKILL"); // its own group: sh and sleep
    await exit;
  };
  t.after(stop);
  f.expose(old.pid);
  notSealed(f, await f.hook(), new RegExp(`pid ${old.pid} `));
  await stop();
  sessionGoesOn(f, await f.hook());
  sealedFromInit(f);
});

test("#5111: an old state.lock file stays where it is", linux, async (t) => {
  const f = folder(t);
  fs.mkdirSync(f.stateDir, { recursive: true });
  fs.writeFileSync(f.fence, "999999999\n");
  notSealed(f, await f.hook(), /old lock/);
  assert.equal(fs.readFileSync(f.fence, "utf8"), "999999999\n");
});

test("#5111: hook input without cwd in a deleted working folder is logged and the session goes on", linux, async (t) => {
  const f = folder(t);
  const gone = path.join(f.root, "gone");
  fs.mkdirSync(gone);
  const inDeletedFolder = ["sh", "-c", 'cd "$1" && rmdir "$1" && shift && exec "$@"', "sh", gone];
  notSealed(f, await f.hook(inDeletedFolder, { input: {} }), /ENOENT.*uv_cwd/);
  assert.equal(fs.existsSync(gone), false);
});

test("#5111: a git that gives no answer in time does not hold up the start; the next hook seals", linux, async (t) => {
  const f = folder(t);
  const bin = path.join(f.root, "bin");
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nsleep 12\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  // From a subfolder: the seal must not land on that folder instead of the root.
  const sub = path.join(f.workspace, "sub");
  fs.mkdirSync(sub);
  const run = await f.hook([], { env: { PATH: `${bin}:${process.env.PATH}` }, input: { cwd: sub } });
  notSealed(f, run, /git rev-parse gave no answer within 3000 ms/);
  assert.ok(run.ms < 10_000, `took ${run.ms} ms`);
  assert.equal(fs.existsSync(f.pluginData), false, "no state folder for a root that is not known");
  const next = await f.hook([], { input: { cwd: sub } });
  sessionGoesOn(f, next);
  assert.equal(next.stderr, "");
  sealedFromInit(f);
});

// Another process that holds the authority, without touching the fence.
async function holdAuthority(t, f) {
  const script = `
    const { DatabaseSync } = await import("node:sqlite");
    globalThis.db = new DatabaseSync(process.argv[1]); // kept: a collected handle drops the lock
    db.exec("BEGIN EXCLUSIVE");
    console.log("held");
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, `${f.fence}.db`], { stdio: ["ignore", "pipe", "ignore"] });
  const exit = new Promise((resolve) => child.once("exit", resolve));
  const release = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  };
  t.after(release);
  await Promise.race([
    new Promise((resolve) => child.stdout.once("data", resolve)),
    exit.then(() => { throw new Error("the holder ended before it held the lock"); })
  ]);
  return release;
}
