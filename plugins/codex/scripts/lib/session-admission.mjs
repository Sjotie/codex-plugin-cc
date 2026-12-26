// Fixed SessionStart -> Bash/Stop/SessionEnd certificate transport. This file
// never scans processes or grants without the existing fenced-lock authority.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveWorkspaceRoot } from "./workspace.mjs";
import { TRANSCRIPT_PATH_ENV } from "./claude-session-transfer.mjs";
import { localReceiptsDir, readLocalReceipts, runningClaudeBinarySha256 } from "./local-receipts.mjs";

export const STATE_LOCK_ADMISSION_ENV = "CODEX_COMPANION_LOCK_ADMISSION";
export const SESSION_START_COMMAND = 'node "${CLAUDE_PLUGIN_ROOT}/scripts/session-lifecycle-hook.mjs" SessionStart';
// Wire version of the exported envelope. Version 2 carried a generation;
// version 3 carries the stable capability C and no source (#1916, LOW-6).
export const ENVELOPE_VERSION = 3;
const SOURCES = new Set(["startup", "resume", "compact", "clear"]);
const HEX64 = /^[a-f0-9]{64}$/;
const RECEIPT_ADAPTER = "session-start-hook-success-v1";
const PROVIDER = "claude-code";
const MANIFEST = new URL("./provider-receipts.json", import.meta.url);
const hash = (text) => createHash("sha256").update(text).digest("hex");
const identity = (st) => `${st.dev}:${st.ino}:${st.birthtimeNs}`;
const fail = (message) => { throw new Error(`Session admission refused: ${message}`); };
// The receipt of the attempt being checked is not recorded yet. A refusal
// like any other; it only tells a waiting consumer that waiting may help.
const notYet = (message) => { throw Object.assign(new Error(`Session admission refused: ${message}`), { receiptPending: true }); };

// Released provider versions are reviewed data, not code (LOW-7). Exactly one
// entry must match version, platform and process.arch; anything missing,
// corrupt or contradictory refuses, also what was proven on this machine.
let manifest = null;
function releaseManifest() {
  if (manifest) return manifest;
  let data;
  try { data = JSON.parse(fs.readFileSync(MANIFEST, "utf8")); } catch { fail("provider receipt manifest missing or corrupt"); }
  const text = (v) => typeof v === "string" && v.length > 0;
  if (data?.schema !== "codex-companion-provider-receipts-v1" || !Array.isArray(data.entries)) fail("provider receipt manifest malformed");
  const keys = new Set();
  for (const e of data.entries) {
    if (!e || e.provider !== PROVIDER || !/^\d+\.\d+\.\d+$/.test(e.version ?? "") || !text(e.platform) || !text(e.arch) ||
      !text(e.receiptAdapter) || !HEX64.test(e.binarySha256 ?? "") || !/^[a-f0-9]{40}$/.test(e.evidenceCommit ?? "") ||
      !text(e.evidenceSummary) || !HEX64.test(e.evidenceSummarySha256 ?? "") || !text(e.fixtures) || !HEX64.test(e.fixturesSha256 ?? "")) fail("provider receipt manifest entry malformed");
    const key = `${e.version}|${e.platform}|${e.arch}`;
    if (keys.has(key)) fail(`provider receipt manifest lists ${key} twice`);
    keys.add(key);
  }
  manifest = data;
  return manifest;
}
const provenEntries = () => releaseManifest().entries;

function releaseEntry(version) {
  return provenEntries().find((e) => e.version === version && e.platform === process.platform && e.arch === process.arch && e.receiptAdapter === RECEIPT_ADAPTER) ?? null;
}

// The proofs made on this machine (#9416). The released manifest names the one
// proof script whose receipts count. localReceiptsDir is only ever set in the
// proof run's own copy of the plugin, so that the run takes this same route.
let local = null;
function localProofs() {
  if (local) return local;
  const { proofScript, localReceiptsDir: runDirectory } = releaseManifest();
  const directory = runDirectory ?? localReceiptsDir();
  local = { directory, ...readLocalReceipts({ directory, receiptAdapter: RECEIPT_ADAPTER, proofScriptSha256: proofScript?.sha256, candidates: runDirectory !== undefined }) };
  return local;
}

// Whether, by which list and why (not) this binary is admitted. Without a
// binarySha256 the answer is about the version only: some binary of it counts.
export function providerAdmission(version, binarySha256) {
  const entry = releaseEntry(version);
  if (entry) {
    const other = binarySha256 && entry.binarySha256 !== binarySha256 ? "; this binary is another one than the proven one, the released list goes by version" : "";
    return { admitted: true, by: "release", reason: `listed in provider-receipts.json${other}` };
  }
  const { receipts, unreadable } = localProofs();
  const mine = receipts.filter((r) => r.version === version);
  const valid = mine.filter((r) => r.problem === null);
  const match = binarySha256 === undefined ? valid[0] : valid.find((r) => r.binarySha256 === binarySha256);
  if (match) return { admitted: true, by: "local", reason: `proven on this machine: ${match.file}` };
  let reason = "no proof in this plugin's provider-receipts.json or on this machine";
  if (valid.length) reason = binarySha256 ? "the proof on this machine is for another binary of this version" : "the running binary could not be identified, so its proof on this machine cannot be matched; resuming the session identifies it again";
  else if (mine.length) reason = mine.map((r) => `${r.file} ${r.problem}`).join("; ");
  else if (unreadable) reason = unreadable;
  return { admitted: false, by: null, reason };
}

export function admissionSources() {
  return { proofScriptSha256: releaseManifest().proofScript?.sha256 ?? null, receiptsDir: localProofs().directory };
}

export function providerVersionProven(version) {
  return providerAdmission(version).admitted;
}

const providerName = (version) => `${PROVIDER} ${typeof version === "string" ? version.slice(0, 32) : "unknown"} on ${process.platform}/${process.arch}`;

function requireProvenVersion(version) {
  const { admitted, reason } = providerAdmission(version);
  if (!admitted) fail(`provider version unproven (${providerName(version)}): ${reason}`);
}

function requireProvenBinary(version, binarySha256) {
  const { admitted, reason } = providerAdmission(version, HEX64.test(binarySha256 ?? "") ? binarySha256 : null);
  if (!admitted) fail(`provider binary unproven (${providerName(version)}): ${reason}`);
}

// For the SessionStart hook: the hash of the running Claude binary, which the
// hook's token carries into the receipt. Consumers never look at processes.
// It reads the whole binary, so only when a proof on this machine could need it
// and not for a native install of a released version. That goes by the real path
// of the running file: a Claude started from another Claude session inherits
// that session's CLAUDE_CODE_EXECPATH and AI_AGENT (measured with 2.1.355).
export function runningBinaryForReceipt() {
  try {
    if (!localProofs().receipts.some((r) => r.problem === null)) return null;
    return runningClaudeBinarySha256(process.ppid, (file) => !releaseEntry(path.basename(file)));
  } catch {
    return null; // a broken manifest refuses everything anyway
  }
}

// The version the running Claude names itself; a hint, the receipt in the
// transcript stays the authority. A native install runs `.../versions/<version>` itself; a
// symlink is not followed, because the launcher's target can be a newer binary
// than the one running, and a notice here makes the receipt check refuse at
// once. Any other executable gives no version and so no notice.
// In stream-json mode (how Factory runs Claude) a hook gets no
// CLAUDE_CODE_EXECPATH (2.1.308 and 2.1.321, measured in #5266), but AI_AGENT
// (claude-code_2-1-321_harness), set from the version the running process
// reports itself; that is the fallback.
function namedRunningVersion() {
  const fromAgent = /^claude-code_(\d+)-(\d+)-(\d+)(?:_|$)/.exec(process.env.AI_AGENT ?? "");
  return /^\d+\.\d+\.\d+$/.exec(path.basename(process.env.CLAUDE_CODE_EXECPATH ?? ""))?.[0] ?? (fromAgent ? fromAgent.slice(1, 4).join(".") : undefined);
}

// Early visibility only, never admission. Returns null when the running version
// is proven or unknown, otherwise a text naming what refuses and the route to a fix.
// binarySha256: what runningBinaryForReceipt found, for a version proven on this machine.
// compact: the start of this session already named an unproven version; only a
// proof on this machine that held then and no longer matches is news.
export function unprovenRunningVersionNotice(binarySha256 = null, { compact = false } = {}) {
  const version = namedRunningVersion();
  if (!version) return null;
  const refuses = "so every Codex state write here (rescue, review, setup, job updates) refuses with 'admission refused'. Retrying does not help.";
  let elsewhere, why;
  try {
    const admission = providerAdmission(version, binarySha256);
    if (admission.admitted || (compact && !providerVersionProven(version))) return null;
    why = admission.reason;
    elsewhere = provenEntries().filter((e) => e.version === version).map((e) => `${e.platform}/${e.arch}`);
  } catch {
    if (compact) return null;
    return `Codex Companion: this plugin's provider-receipts.json is missing or malformed, ${refuses} ` +
      "Reinstall or update the plugin; the manifest is reviewed data and is not repaired here.";
  }
  const where = elsewhere.length ? ` (it is proven only on ${[...new Set(elsewhere)].join(", ")})` : "";
  return `Codex Companion: Claude Code ${version} on ${process.platform}/${process.arch} has no valid receipt proof${where}, ${refuses} Reason: ${why}. ` +
    "The fix is the native receipt proof on this machine, run in a clean checkout of the installed release of the codex-plugin-cc source repository (not the installed plugin): " +
    `uv run python tests/fenced-lock/macos-d-pty-probe.py --expect-version ${version} --local-receipt. A green run admits this version for sessions started or resumed after it.`;
}

export function resolveAdmissionStateDirForWorkspace(workspaceRoot) {
  let canonical = workspaceRoot;
  try { canonical = fs.realpathSync.native(workspaceRoot); } catch { /* same fallback as state resolution */ }
  const slug = (path.basename(workspaceRoot) || "workspace").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const stateRoot = process.env.CLAUDE_PLUGIN_DATA ? path.join(process.env.CLAUDE_PLUGIN_DATA, "state") : path.join(os.tmpdir(), "codex-companion");
  return path.join(stateRoot, `${slug}-${hash(canonical).slice(0, 16)}`);
}

export function resolveAdmissionStateDir(cwd) {
  return resolveAdmissionStateDirForWorkspace(resolveWorkspaceRoot(cwd));
}

function providerRoot(create = false) {
  const requested = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  if (!path.isAbsolute(requested)) fail("provider config root is not absolute");
  if (create) fs.mkdirSync(requested, { recursive: true });
  return fs.realpathSync(requested);
}

function locatorPath(sessionId, create = false) {
  if (typeof sessionId !== "string" || !sessionId) fail("native session id missing");
  const configRoot = providerRoot(create);
  const dir = path.join(configRoot, "codex-companion-session-admission");
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { configRoot, file: path.join(dir, `${hash(sessionId)}.json`) };
}

// A fresh Claude session may not have created its transcript or project
// directory yet. Bind its one exact future path; only ENOENT permits walking
// to an existing ancestor. The hook never creates a transcript directory.
export function bindTranscriptPath(file) {
  if (!path.isAbsolute(file ?? "")) fail("transcript path is not absolute");
  let current = path.resolve(file);
  const missing = [];
  for (;;) {
    try {
      const existing = fs.realpathSync(current);
      const st = fs.statSync(existing);
      if (missing.length ? !st.isDirectory() : !st.isFile()) fail("transcript path has an unexpected object");
      return path.join(existing, ...missing);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function epochFor(locator) {
  return hash(JSON.stringify([locator.nonce, locator.locatorId, locator.configRoot, locator.sessionId, locator.root, locator.fence, locator.transcriptPath, locator.cwd]));
}

function sameLocator(a, b) {
  return ["version", "sessionId", "bindingEpoch", "locatorId", "configRoot", "root", "fence", "transcriptPath", "cwd", "nonce"].every((key) => a?.[key] === b?.[key]);
}

export function readSessionLocator(sessionId) {
  let configRoot, file;
  try { ({ configRoot, file } = locatorPath(sessionId)); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) fail("locator is not a regular file");
    const value = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (value?.version !== 1 || value.sessionId !== sessionId || value.configRoot !== configRoot ||
      value.locatorId !== identity(st) || typeof value.nonce !== "string" || !/^[a-f0-9]{64}$/.test(value.nonce) ||
      !path.isAbsolute(value.root ?? "") || value.fence !== path.join(value.root, "state.lock") ||
      !path.isAbsolute(value.transcriptPath ?? "") || !path.isAbsolute(value.cwd ?? "") || value.bindingEpoch !== epochFor(value)) fail("locator corrupt or replaced");
    return value;
  } finally { fs.closeSync(fd); }
}

export function createSessionLocator(sessionId, fence, transcriptPath, cwd) {
  const { configRoot, file } = locatorPath(sessionId, true);
  fs.mkdirSync(path.dirname(fence), { recursive: true });
  const root = fs.realpathSync(path.dirname(fence));
  const transcript = bindTranscriptPath(transcriptPath);
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600); }
  catch (error) { if (error.code === "EEXIST") return readSessionLocator(sessionId); throw error; }
  try {
    const locator = { version: 1, sessionId, nonce: randomBytes(32).toString("hex"), configRoot,
      locatorId: identity(fs.fstatSync(fd, { bigint: true })), root, fence: path.join(root, "state.lock"), transcriptPath: transcript, cwd: fs.realpathSync(cwd) };
    locator.bindingEpoch = epochFor(locator);
    fs.writeFileSync(fd, `${JSON.stringify(locator)}\n`);
    fs.fsyncSync(fd);
    return locator;
  } finally { fs.closeSync(fd); }
}

export function bindingCheck(locator) {
  return (ctx) => {
    const now = readSessionLocator(locator.sessionId);
    return sameLocator(now, locator) && ctx.sessionId === locator.sessionId && ctx.bindingEpoch === locator.bindingEpoch &&
      (!ctx.admission || ctx.admission.fence === locator.fence);
  };
}

// Compact records the current folder. Its merged context has no source of its
// own, so use the preceding receipt's hook name, checked against the token below.
function receiptCwdMatches(locator, cwd, hookName) {
  return path.isAbsolute(cwd ?? "") && (hookName === "SessionStart:compact" || fs.realpathSync(cwd) === locator.cwd);
}

// expected = {capabilityId, attemptId, source}; source null accepts the
// source the receipt names. Returns the token of exactly this attempt.
export function readSessionReceipt(locator, expected) {
  // Read every complete line; malformed or partial provider output is unknown.
  // No cache: a later failed SessionStart must revoke an older success receipt.
  let text;
  try {
    if (fs.realpathSync(locator.transcriptPath) !== locator.transcriptPath || !fs.lstatSync(locator.transcriptPath).isFile()) fail("provider transcript path changed or is not a regular file");
    text = fs.readFileSync(locator.transcriptPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") notYet("provider transcript not created yet");
    throw error;
  }
  if (!text || !text.endsWith("\n")) notYet("provider transcript incomplete");
  let latest = null;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    const a = r?.attachment;
    // This provider record conveys context, not hook completion. It can never
    // grant admission; only a separate, fully validated completion may do so.
    // Claude merges the context of every SessionStart hook into this one
    // record, so it holds one string per hook that gave context (#1916).
    if (a?.command !== SESSION_START_COMMAND && r?.type === "attachment" && typeof r.version === "string" && providerVersionProven(r.version) &&
      r.sessionId === locator.sessionId && r.isSidechain === false && a?.type === "hook_additional_context" &&
      receiptCwdMatches(locator, r.cwd, latest?.attachment?.hookName) &&
      a.hookEvent === "SessionStart" && a.hookName === "SessionStart" &&
      Array.isArray(a.content) && a.content.length > 0 && a.content.every((item) => typeof item === "string") && typeof a.toolUseID === "string" &&
      !Object.hasOwn(a, "command") && !Object.hasOwn(a, "exitCode")) continue;
    if (a?.command === SESSION_START_COMMAND || (r?.type === "attachment" && (a?.hookEvent === "SessionStart" || a?.hookName === "SessionStart" || String(a?.hookName ?? "").startsWith("SessionStart:")))) {
      // Other configured hooks have their own command and cannot confirm or
      // invalidate our attempt. An unidentified command remains unknown.
      if (typeof a.command === "string" && a.command.trim() !== "" && a.command !== SESSION_START_COMMAND) continue;
      latest = r;
    }
  }
  if (!latest) notYet("no SessionStart receipt recorded yet");
  const a = latest.attachment;
  let output = null;
  try { output = JSON.parse(a?.stdout); } catch { output = null; }
  const token = output?.codexStateLockAdmission ?? null;
  const ours = typeof token?.attemptId === "string" && token.attemptId === expected?.attemptId;
  const completed = latest.type === "attachment" && a?.type === "hook_success" && a.hookEvent === "SessionStart" && a.exitCode === 0 && a.command === SESSION_START_COMMAND;
  // Our own command failed or crashed. With this attempt's token the failure
  // is this attempt's; without one it may belong to an earlier attempt.
  if (!completed && !ours && latest.type === "attachment" && a?.command === SESSION_START_COMMAND) notYet("latest receipt belongs to an earlier attempt");
  // Every other path refuses an unlisted version anyway; name it, before the
  // record is read as a receipt. The context skip above only knows proven
  // shapes, so for an unproven version the merged context record is 'latest'
  // and would read as "receipt not proven" (#5266).
  requireProvenVersion(latest.version);
  if (!completed) fail("latest provider receipt not proven");
  if (latest.sessionId !== locator.sessionId || latest.isSidechain !== false ||
    !receiptCwdMatches(locator, latest.cwd, a.hookName)) fail("latest provider receipt not proven");
  if (!ours) {
    // A complete success of another attempt: this attempt has none yet.
    if (typeof token?.attemptId === "string" && HEX64.test(token.attemptId)) notYet("receipt of this attempt not recorded yet");
    fail("provider receipt token mismatch");
  }
  if (output.continue !== true || output.suppressOutput !== true || token.capabilityId !== expected.capabilityId ||
    token.sessionId !== locator.sessionId || token.root !== locator.root || !SOURCES.has(token.source) ||
    a.hookName !== `SessionStart:${token.source}` || (expected.source != null && token.source !== expected.source)) fail("provider receipt token mismatch");
  // A proof made on this machine is for one binary: the one this attempt's hook measured.
  requireProvenBinary(latest.version, token.binarySha256);
  return token;
}

export function sessionChecks(locator) {
  return { sessionBindingCheck: bindingCheck(locator), sessionReceiptCheck: (ctx) => {
    if (!bindingCheck(locator)(ctx)) return false;
    try {
      readSessionReceipt(locator, { capabilityId: ctx.capabilityId, attemptId: ctx.attemptId, source: ctx.source ?? null });
    } catch (error) {
      if (error?.receiptPending === true) return "pending";
      throw error;
    }
    return true;
  } };
}

export function validStartInput(input) {
  if (!input || !path.isAbsolute(input.cwd ?? "") || !path.isAbsolute(input.transcript_path ?? "") ||
    typeof input.session_id !== "string" || input.session_id !== process.env.CLAUDE_CODE_SESSION_ID || !SOURCES.has(input.source)) fail("SessionStart identity, root or source unknown");
}

// The capability C is stable over a successful compact. It is unpredictable
// but not a secret: it only works together with the authority row, the base
// certificate, the locator binding and the current attempt's receipt.
export function envelopeFor(locator, capability) {
  return { version: ENVELOPE_VERSION, sessionId: locator.sessionId, bindingEpoch: locator.bindingEpoch, capabilityId: capability.id,
    root: locator.root, transcriptPath: locator.transcriptPath, configRoot: locator.configRoot, admission: capability.admission };
}

const ENVELOPE_KEYS = ["version", "sessionId", "bindingEpoch", "capabilityId", "root", "transcriptPath", "configRoot", "admission"];

// What Claude recorded for this session's last run of our SessionStart hook,
// for the refusal message only (#5266 r2): a timeout or the hook's own reason
// (such as "state-lock stop-old"). Never part of an admission decision, so it
// reads loosely and gives null on anything it cannot read.
const OUTCOME_STDERR_MAX = 600;
const OUTCOME_TRANSCRIPT_MAX = 64 * 1024 * 1024;
function startHookOutcome() {
  const file = process.env[TRANSCRIPT_PATH_ENV];
  if (!file || !path.isAbsolute(file)) return null;
  let text;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    if (st.size > OUTCOME_TRANSCRIPT_MAX) return `the hook's outcome was not read: the transcript ${file} is ${Math.round(st.size / 1048576)} MB, above the ${OUTCOME_TRANSCRIPT_MAX / 1048576} MB this message reads; its last SessionStart record of session-lifecycle-hook.mjs says what happened`;
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  let last = null;
  for (const line of text.split("\n")) {
    if (!line.includes("session-lifecycle-hook.mjs")) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const a = r?.attachment;
    if (r?.type === "attachment" && a?.command === SESSION_START_COMMAND && a.hookEvent === "SessionStart" &&
      (!process.env.CODEX_COMPANION_SESSION_ID || r.sessionId === process.env.CODEX_COMPANION_SESSION_ID)) last = r;
  }
  if (!last) return null;
  const a = last.attachment;
  const at = `Claude's last record of the hook (${typeof last.timestamp === "string" ? last.timestamp : "no time"}, ${a.hookName})`;
  const ran = Number.isFinite(a.durationMs) ? ` after ${a.durationMs} ms` : "";
  // A later run can clear the export and end without a record of its own.
  if (a.type === "hook_success") return `${at} says it succeeded, but this shell holds no admission now (a later run may have cleared it without a record)`;
  if (a.type === "hook_cancelled") {
    return a.timedOut === true && Number.isFinite(a.timeoutMs)
      ? `${at}: cancelled at its ${a.timeoutMs} ms timeout${ran}`
      : `${at}: cancelled${ran}`;
  }
  const stderr = String(a.stderr ?? "");
  const shown = stderr.length > OUTCOME_STDERR_MAX
    ? `${stderr.slice(0, OUTCOME_STDERR_MAX)} [${stderr.length - OUTCOME_STDERR_MAX} more characters in the transcript record]`
    : stderr;
  return `${at}: ${a.type ?? "failed"} (exit ${a.exitCode ?? "unknown"})${ran}: ${shown || "no stderr recorded"}`;
}

// Why this consumer has no admission, for the refusal message only (#5266):
// the lock itself then reports just "admission certificate missing". Names
// the two causes seen in use; any other (a malformed or replaced envelope or
// locator) keeps the lock's own reason. Reads, never repairs.
function consumerRefusalHint(fencePath, target) {
  try {
    const raw = process.env[STATE_LOCK_ADMISSION_ENV];
    if (!raw) return `no Codex state admission from this Claude session's SessionStart hook (${STATE_LOCK_ADMISSION_ENV} ${raw === "" ? `is empty: ${startHookOutcome() ?? "the hook did not complete"}` : "is not set"}); ` +
      "resuming or restarting this Claude session runs the hook again; " +
      "on macOS only a Bash call in a Claude session whose Codex SessionStart hook succeeded can write Codex state";
    const envelope = JSON.parse(raw);
    if (typeof envelope?.root !== "string") return null;
    let requested = path.dirname(fencePath);
    try { requested = fs.realpathSync(requested); } catch { /* a root never prepared has no directory yet */ }
    if (envelope.root === requested) return null;
    let started = envelope.root;
    try { started = readSessionLocator(envelope.sessionId)?.cwd ?? started; } catch { /* the envelope's root names it too */ }
    const route = target ? `for ${target}, start a Claude session in ${target}` : `${requested} belongs to another workspace or CLAUDE_PLUGIN_DATA; start a Claude session in that workspace`;
    return `this Claude session's state admission belongs to the workspace this Claude session started in (${started}); ` +
      `on macOS a session writes Codex state only for that workspace and CLAUDE_PLUGIN_DATA (#1916): ${route}`;
  } catch {
    return null;
  }
}

// target: the workspace the caller asked for (null: only a state directory is
// known), named in the refusal hint.
export function consumerSessionOptions(fencePath, target = null) {
  let envelope = null;
  let locator = null;
  try {
    envelope = JSON.parse(process.env[STATE_LOCK_ADMISSION_ENV] ?? "null");
    const session = process.env.CODEX_COMPANION_SESSION_ID;
    // attemptId only in an activation of a fixed Stop/SessionEnd hook.
    const keys = Object.keys(envelope ?? {}).filter((key) => key !== "attemptId");
    if (envelope?.version !== ENVELOPE_VERSION || keys.length !== ENVELOPE_KEYS.length || !ENVELOPE_KEYS.every((key) => keys.includes(key)) ||
      !HEX64.test(envelope.capabilityId ?? "") || (Object.hasOwn(envelope, "attemptId") && !HEX64.test(envelope.attemptId ?? "")) ||
      !session || session !== process.env.CLAUDE_CODE_SESSION_ID || envelope.sessionId !== session ||
      envelope.root !== fs.realpathSync(path.dirname(fencePath))) fail("consumer session root mismatch");
    locator = readSessionLocator(session);
    if (!locator || locator.bindingEpoch !== envelope.bindingEpoch || locator.root !== envelope.root ||
      locator.configRoot !== envelope.configRoot || locator.transcriptPath !== envelope.transcriptPath || locator.fence !== path.join(fs.realpathSync(path.dirname(fencePath)), path.basename(fencePath))) fail("consumer locator mismatch");
  } catch {
    envelope = null;
    locator = null;
  }
  return {
    // Text only, for the refusal message (#5266): never an option of the lock.
    // Built only when a refusal is reported.
    refusalHint: envelope ? null : () => consumerRefusalHint(fencePath, target),
    consumeAdmission: envelope?.admission ?? null,
    consumeSessionAdmission: envelope ? { sessionId: envelope.sessionId, bindingEpoch: envelope.bindingEpoch, capabilityId: envelope.capabilityId,
      ...(Object.hasOwn(envelope, "attemptId") ? { attemptId: envelope.attemptId } : {}) } : null,
    ...(locator ? sessionChecks(locator) : { sessionBindingCheck: () => false, sessionReceiptCheck: () => false })
  };
}
