import { stderrf } from "./stderr-writer.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { StateLockTimeout, StateLockUnavailable, domainVerdict, openFencedLock } from "./fenced-lock.mjs";
import { acquireWithSealWait, startCommandSealWaitMs } from "./seal-wait.mjs";
import { isTerminalJobStatus, isWaitingJobStatus } from "./job-status.mjs";
import { isProcessAlive } from "./process.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";
import { STATE_LOCK_ADMISSION_ENV, resolveAdmissionStateDir, resolveAdmissionStateDirForWorkspace, readSessionLocator, createSessionLocator, sessionChecks, validStartInput, envelopeFor, consumerSessionOptions, bindTranscriptPath } from "./session-admission.mjs";
export { STATE_LOCK_ADMISSION_ENV } from "./session-admission.mjs";

const STATE_VERSION = 1;
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
const FALLBACK_STATE_ROOT_DIR = path.join(os.tmpdir(), "codex-companion");
const STATE_FILE_NAME = "state.json";
const JOBS_DIR_NAME = "jobs";
const MAX_JOBS = 50;
const RESUMABLE_TASK_MAX_AGE_ENV = "CODEX_COMPANION_RESUMABLE_TASK_MAX_AGE_MS";
const DEFAULT_RESUMABLE_TASK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const UNREPORTED_PROCESS_EXIT_MESSAGE = "Process exited without reporting.";

const LOCK_NAME = "state.lock";
const LOCK_RETRY_DELAY_MS = 50;
const LOCK_TIMEOUT_MS = 10000;
// Linux SessionStart: how long the hook waits for another holder or an old process.
const SESSION_START_SEAL_WAIT_MS = 500;
// And how long it waits for git to name the workspace root.
const SESSION_START_GIT_TIMEOUT_MS = 3000;
// Only the SessionStart route performs macOS process proof. Bash and workers
// consume its bound certificate; the shared MACOS_SCAN_PROVEN stays false.
const MACOS_SESSION_START_SCAN_PROVEN = true;

function nowIso() {
  return new Date().toISOString();
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: {
      stopReviewGate: false
    },
    jobs: []
  };
}

function stateFileAt(stateDir) {
  return path.join(stateDir, STATE_FILE_NAME);
}

function jobsDirAt(stateDir) {
  return path.join(stateDir, JOBS_DIR_NAME);
}

function jobFileAt(stateDir, jobId) {
  return path.join(jobsDirAt(stateDir), `${jobId}.json`);
}

function ensureStateDirAt(stateDir) {
  fs.mkdirSync(jobsDirAt(stateDir), { recursive: true });
}

/** @param {string} cwd @param {{ gitTimeoutMs?: number }} [options] */
function resolveWorkspaceState(cwd, { gitTimeoutMs } = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd, { timeoutMs: gitTimeoutMs });
  return { workspaceRoot, stateDir: resolveAdmissionStateDirForWorkspace(workspaceRoot) };
}

export function resolveStateDir(cwd) {
  return resolveAdmissionStateDir(cwd);
}

export function resolveStateFile(cwd) {
  return stateFileAt(resolveStateDir(cwd));
}

export function resolveJobsDir(cwd) {
  return jobsDirAt(resolveStateDir(cwd));
}

export function ensureStateDir(cwd) {
  ensureStateDirAt(resolveStateDir(cwd));
}

// ---------------------------------------------------------------------------
// State lock (#1916): a fence directory on state.lock plus a kernel lock on
// state.lock.db, through the shared fenced-lock module. Old plugin versions
// cannot take or remove the fence; a fence admits new writers only once it is
// sealed (no old plugin process from before the fence still alive).
// ---------------------------------------------------------------------------

const PLUGIN_SCRIPT_RE = /[\\/]scripts[\\/](codex-companion|session-lifecycle-hook|stop-review-gate-hook|app-server-broker)\.mjs$/;
const COMPANION_SCRIPT = fileURLToPath(new URL("../codex-companion.mjs", import.meta.url));

// A plugin process is one whose argv names one of the plugin's scripts (design §5).
export function matchPluginArgv(argv) {
  for (let i = 0; i < argv.length; i++) {
    const m = PLUGIN_SCRIPT_RE.exec(argv[i]);
    if (m) return { script: `${m[1]}.mjs`, sub: String(argv[i + 1] ?? "").slice(0, 64) || null };
  }
  return null;
}

function stateLockOptions(cwd) {
  return {
    argvMatch: matchPluginArgv,
    // O2 leaves state.lock.<pid>; with two names it reads as "already mine" (design §4.1).
    residueMatch: (name) => /^state\.lock\.[0-9]+$/.test(name),
    // The old broker only imports resolveStateDir from state.mjs (bouwvoorwaarde 4).
    noLockPathScripts: new Set(["app-server-broker.mjs"]),
    deadlineMs: LOCK_TIMEOUT_MS,
    retryMs: LOCK_RETRY_DELAY_MS,
    ownerInfo: () => ({ script: path.basename(process.argv[1] ?? "") }),
    timeoutHint: `see: node "${COMPANION_SCRIPT}" state-lock status --cwd "${cwd}"`,
    fenceReadme: `Do not remove: this is the fence of the Codex plugin state lock (#1916). Status: node "${COMPANION_SCRIPT}" state-lock status --cwd "${cwd}"\n`
  };
}

export function resolveLockPath(cwd) {
  return path.join(resolveStateDir(cwd), LOCK_NAME);
}

export function openStateLock(cwd, options = {}) {
  const { workspaceRoot, stateDir } = resolveWorkspaceState(cwd, options);
  return openConsumerLock(cwd, path.join(stateDir, LOCK_NAME), workspaceRoot);
}

// For state-lock --all: a state directory found on disk, without a workspace.
export function openStateLockAt(stateDir) {
  return openConsumerLock(stateDir, path.join(stateDir, LOCK_NAME), null);
}

// target: the workspace a refusal hint names (#5266), null when unknown.
function openConsumerLock(cwd, fence, target) {
  const options = stateLockOptions(cwd);
  if (process.platform !== "darwin") return openFencedLock(fence, options);
  const { refusalHint = null, ...lockOptions } = { ...options, ...consumerSessionOptions(fence, target) };
  const lock = openFencedLock(fence, lockOptions);
  if (!refusalHint) return lock;
  // #5266: the lock reports only "admission certificate missing"; add why this
  // consumer has none. The text changes, the refusal does not.
  return { ...lock, acquire: (...args) => {
    try { return lock.acquire(...args); }
    catch (error) {
      const hint = error instanceof StateLockTimeout ? refusalHint() : null;
      // V8 formats error.stack on first access, so the stack shows it too.
      if (hint) error.message = `${error.message}; ${hint}`;
      throw error;
    }
  } };
}

function hookLock(locator) {
  return openFencedLock(locator.fence, { ...stateLockOptions(locator.cwd), ...sessionChecks(locator) });
}

// Called before stdin parsing on every registered SessionStart. A known native
// SID locates its original A even when the requested workspace/data root moved.
// The pending attempt T stops the current capability C at once; C survives
// only if this attempt turns out to be a compact that can prove its ready
// predecessor (see the attempt contract in fenced-lock.mjs).
export function beginSessionStateLockStart() {
  if (process.platform !== "darwin") return null;
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
  if (typeof sessionId !== "string" || !sessionId) throw new StateLockUnavailable("SessionStart native session id missing");
  const locator = readSessionLocator(sessionId);
  if (!locator) return null;
  const result = hookLock(locator).beginSessionAttempt({ sessionId, bindingEpoch: locator.bindingEpoch, deadlineMs: 1000 });
  if (!result.ok) throw new StateLockUnavailable(result.reason);
  return { locator, attemptId: result.attemptId };
}

// Only the fixed SessionStart uses this route. Startup, resume and clear prove
// and seal (prepareAdmission) and receive a new C; compact takes no new proof
// and keeps the candidate C, validated as it is now. Returns the envelope to
// export and the token for stdout, which Claude records as the receipt.
export function completeSessionStateLockStart(cwd, sessionId, input = {}, started = null) {
  if (process.platform !== "darwin") return null;
  validStartInput({ ...input, cwd, session_id: sessionId });
  let locator = started?.locator ?? readSessionLocator(sessionId);
  // Compact reports the current folder, but admission stays bound to the start folder.
  if (input.source === "compact" && locator) cwd = locator.cwd;
  const stateDir = resolveStateDir(cwd);
  if (!locator) locator = createSessionLocator(sessionId, path.join(stateDir, LOCK_NAME), input.transcript_path, cwd);
  let attemptId = started?.attemptId;
  if (!attemptId) {
    const begun = hookLock(locator).beginSessionAttempt({ sessionId, bindingEpoch: locator.bindingEpoch, deadlineMs: 1000 });
    if (!begun.ok) throw new StateLockUnavailable(begun.reason);
    attemptId = begun.attemptId;
  }
  // Root/SID/transcript movement never rebinds an existing session. Its old
  // capability was already stopped on the original authority above.
  if (locator.root !== fs.realpathSync(stateDir) || locator.cwd !== fs.realpathSync(cwd) ||
    locator.transcriptPath !== bindTranscriptPath(input.transcript_path)) throw new StateLockUnavailable("SessionStart session root or transcript changed; state writes refused");
  let admission;
  if (input.source !== "compact") {
    const proofLock = openFencedLock(locator.fence, { ...stateLockOptions(cwd), ...sessionChecks(locator),
      domain: () => domainVerdict({ macosScanProven: MACOS_SESSION_START_SCAN_PROVEN }) });
    const result = proofLock.prepareAdmission({ deadlineMs: 1000 });
    if (!result.ok) throw new StateLockUnavailable(`SessionStart could not seal the state lock: ${result.reason}; state writes refused`);
    admission = result.admission;
  }
  const finished = hookLock(locator).finishSessionAttempt({ sessionId, bindingEpoch: locator.bindingEpoch, attemptId,
    source: input.source, ...(admission ? { admission } : {}), deadlineMs: 1000 });
  if (!finished.ok) throw new StateLockUnavailable(`SessionStart attempt not published: ${finished.reason}; state writes refused`);
  return {
    envelope: envelopeFor(locator, finished.capability),
    token: { capabilityId: finished.capability.id, attemptId, sessionId, root: locator.root, source: input.source }
  };
}

// Linux (#5111): the SessionStart hook runs outside Claude's sandbox, so it can
// seal the fence that a first command inside the sandbox (its own PID
// namespace) cannot. It takes the lock once, exactly as any state change there
// would, and so waits for the same holders and old processes, only shorter.
// Returns null when the fence is sealed, otherwise why it is not. Outside the
// init PID namespace it leaves the folder alone: a scan there proves nothing.
// A git that gives no answer in time throws: without the root there is no lock to seal.
export function sealStateLockAtSessionStart(cwd) {
  if (process.platform !== "linux") return null;
  const lock = openStateLock(cwd, { gitTimeoutMs: SESSION_START_GIT_TIMEOUT_MS });
  if (lock.status().sealed) return null;
  const domain = domainVerdict();
  if (domain.verdict !== "initial") return `domain ${domain.verdict}: ${domain.reason}`;
  try {
    lock.release(lock.acquire({ deadlineMs: SESSION_START_SEAL_WAIT_MS }));
  } catch (error) {
    // A session that started at the same time may have sealed it meanwhile.
    if (!lock.status().sealed) throw error;
  }
  return null;
}

// Recovery is deliberately limited to these two registered fixed hooks. They
// consume current ready-state + the provider receipt; they never scan or seal.
// The activation binds C and the current attempt T: a later attempt, also a
// compact that keeps C, makes this activation refuse.
const activeFixedEndAdmissions = new WeakSet();

export function activateFixedHookAdmission(input, event) {
  if (process.platform !== "darwin") return null;
  process.env[STATE_LOCK_ADMISSION_ENV] = "";
  if (!["Stop", "SessionEnd"].includes(event)) throw new StateLockUnavailable("Only fixed Stop and SessionEnd hooks may activate admission");
  const entry = fileURLToPath(new URL(event === "Stop" ? "../stop-review-gate-hook.mjs" : "../session-lifecycle-hook.mjs", import.meta.url));
  if (!process.argv[1] || fs.realpathSync(process.argv[1]) !== fs.realpathSync(entry) ||
    (event === "SessionEnd" && process.argv[2] !== "SessionEnd")) throw new StateLockUnavailable("Admission activation requires its fixed hook entrypoint");
  if (typeof input?.session_id !== "string" ||
    input.session_id !== process.env.CLAUDE_CODE_SESSION_ID || !path.isAbsolute(input.cwd ?? "") ||
    !path.isAbsolute(input.transcript_path ?? "")) throw new StateLockUnavailable("Fixed hook identity unknown; state writes refused");
  const locator = readSessionLocator(input.session_id);
  if (!locator || locator.root !== fs.realpathSync(resolveStateDir(input.cwd)) || locator.cwd !== fs.realpathSync(input.cwd) ||
    locator.transcriptPath !== bindTranscriptPath(input.transcript_path)) throw new StateLockUnavailable("Fixed hook session root or transcript mismatch");
  const current = hookLock(locator).readSessionCapability({ sessionId: input.session_id, bindingEpoch: locator.bindingEpoch, deadlineMs: 1000 });
  if (!current) throw new StateLockUnavailable("Fixed hook has no proven current SessionStart receipt");
  const envelope = { ...envelopeFor(locator, current.capability), attemptId: current.attempt.id };
  process.env.CODEX_COMPANION_SESSION_ID = input.session_id;
  process.env[STATE_LOCK_ADMISSION_ENV] = JSON.stringify(envelope);
  if (event === "SessionEnd") activeFixedEndAdmissions.add(envelope);
  return envelope;
}

// Complete the exact activation that performed cleanup. Never read or adopt
// the latest attempt here: a concurrent SessionStart owns its own proof.
export function completeFixedSessionEndAdmission(envelope) {
  if (process.platform !== "darwin") return;
  const entry = fileURLToPath(new URL("../session-lifecycle-hook.mjs", import.meta.url));
  if (!process.argv[1] || fs.realpathSync(process.argv[1]) !== fs.realpathSync(entry) || process.argv[2] !== "SessionEnd" ||
    !envelope || !activeFixedEndAdmissions.has(envelope) || envelope.sessionId !== process.env.CLAUDE_CODE_SESSION_ID) {
    throw new StateLockUnavailable("SessionEnd completion requires its original fixed-hook activation");
  }
  const locator = readSessionLocator(envelope.sessionId);
  if (!locator || locator.bindingEpoch !== envelope.bindingEpoch || locator.root !== envelope.root ||
    locator.configRoot !== envelope.configRoot || locator.transcriptPath !== envelope.transcriptPath) {
    throw new StateLockUnavailable("SessionEnd binding changed before completion");
  }
  const result = hookLock(locator).revokeSessionCapability({ sessionId: envelope.sessionId, bindingEpoch: envelope.bindingEpoch,
    capabilityId: envelope.capabilityId, attemptId: envelope.attemptId, admission: envelope.admission, deadlineMs: 1000 });
  if (!result.ok) throw new StateLockUnavailable(result.reason);
  activeFixedEndAdmissions.delete(envelope);
  process.env[STATE_LOCK_ADMISSION_ENV] = "";
}

// Every directory that can hold state directories: the plugin data dir of
// this process (when set) and the /tmp fallback.
export function resolveStateRoots() {
  const roots = [];
  const pluginDataDir = process.env[PLUGIN_DATA_ENV];
  if (pluginDataDir) roots.push(path.join(pluginDataDir, "state"));
  roots.push(FALLBACK_STATE_ROOT_DIR);
  return roots;
}

// Diagnosis for state-lock status (design §6.3, §6.5): job files without an
// index entry (orphans, e.g. after a crash between commit and prune), and
// index members whose JSON cannot be read (never pruned).
export function artifactReport(stateDir) {
  const jobsDir = path.join(stateDir, JOBS_DIR_NAME);
  let indexed = [];
  try {
    indexed = JSON.parse(fs.readFileSync(path.join(stateDir, STATE_FILE_NAME), "utf8")).jobs ?? [];
  } catch {
    indexed = [];
  }
  const ids = new Set(indexed.map((job) => job.id));
  let names = [];
  try {
    names = fs.readdirSync(jobsDir);
  } catch {
    names = [];
  }
  const orphans = names.filter((name) => /\.(json|log)$/.test(name) && !ids.has(name.replace(/\.(json|log)$/, "")));
  const unreadable = indexed
    .filter((job) => {
      try {
        const record = JSON.parse(fs.readFileSync(path.join(jobsDir, `${job.id}.json`), "utf8"));
        return !record || record.id !== job.id;
      } catch (error) {
        return error?.code !== "ENOENT";
      }
    })
    .map((job) => job.id);
  return { indexed: indexed.length, orphans, unreadable };
}

// lockOptions.deadlineMs: the final worker publication takes single attempts
// and paces them itself (tracked-jobs.mjs); everything else keeps the default.
// Resolve workspaceRoot and stateDir once before acquiring the lock so the
// critical section never spawns `git rev-parse` while holding the authority.
function withStateLock(cwd, fn, lockOptions = {}, resolved = null) {
  const { workspaceRoot, stateDir } = resolved ?? resolveWorkspaceState(cwd);
  const lock = openConsumerLock(cwd, path.join(stateDir, LOCK_NAME), workspaceRoot);
  // #4648: a failure on an unsealed fence names the old plugin processes it waits
  // for (seal-wait.mjs); a caller-paced deadlineMs is left alone.
  const handle = acquireWithSealWait(lock, { deadlineMs: lockOptions.deadlineMs, companionScript: COMPANION_SCRIPT, cwd });
  try {
    ensureStateDirAt(stateDir);
    return fn({ lock, handle, stateDir });
  } finally {
    lock.release(handle);
  }
}

// #4648: the pre-flight of a command that starts work. If old plugin processes
// from before the fence hold the seal, wait for them here, once (up to
// CODEX_COMPANION_SEAL_WAIT_MS in total, default 60 s), and fail with the named
// blockers. Any other lock failure surfaces here too: the first real write
// would throw the same error, so failing now only saves a second wait.
export function awaitStateLockSeal(cwd, waitMs = startCommandSealWaitMs(globalThis.process["env"])) {
  const lock = openStateLock(cwd);
  lock.release(acquireWithSealWait(lock, { waitMs, companionScript: COMPANION_SCRIPT, cwd }));
}

function loadStateAt(stateDir) {
  const stateFile = stateFileAt(stateDir);
  if (!fs.existsSync(stateFile)) {
    return defaultState();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return {
      ...defaultState(),
      ...parsed,
      config: {
        ...defaultState().config,
        ...(parsed.config ?? {})
      },
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
    };
  } catch {
    return defaultState();
  }
}

export function loadState(cwd) {
  return loadStateAt(resolveStateDir(cwd));
}

function byNewestFirst(left, right) {
  return String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? ""));
}

function isResumableTaskJob(job) {
  return job.jobClass === "task" && Boolean(job.threadId) && isTerminalJobStatus(job.status);
}

function resolveResumableTaskMaxAgeMs() {
  const parsed = Number(process.env[RESUMABLE_TASK_MAX_AGE_ENV]);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_RESUMABLE_TASK_MAX_AGE_MS;
  }
  return Math.max(1, Math.floor(parsed));
}

function isRecentJob(job, nowMs, maxAgeMs) {
  const updatedMs = Date.parse(job.updatedAt ?? "");
  return Number.isFinite(updatedMs) && nowMs - updatedMs < maxAgeMs;
}

function pruneJobs(jobs, protectedByEffective = new Set()) {
  const sorted = [...jobs].sort(byNewestFirst);
  if (sorted.length <= MAX_JOBS) {
    return sorted;
  }

  // Never prune an active job. Also keep the newest resumable task of a
  // session while it is recent: once a session id is set, --resume-last has
  // no fallback, so losing that one job loses the session's thread history.
  // The age limit (CODEX_COMPANION_RESUMABLE_TASK_MAX_AGE_MS, default seven
  // days) stops old sessions from staying in the index forever. Jobs
  // without a session id form one group, matching how they are visible to
  // --resume-last.
  const nowMs = Date.now();
  const maxResumableAgeMs = resolveResumableTaskMaxAgeMs();
  const protectedIds = new Set();
  const sessionsWithResumable = new Set();
  for (const job of sorted) {
    if (isWaitingJobStatus(job.status) || protectedByEffective.has(job.id)) {
      protectedIds.add(job.id);
    }
    const sessionKey = job.sessionId ?? "";
    if (
      !sessionsWithResumable.has(sessionKey) &&
      isResumableTaskJob(job) &&
      isRecentJob(job, nowMs, maxResumableAgeMs)
    ) {
      sessionsWithResumable.add(sessionKey);
      protectedIds.add(job.id);
    }
  }

  const retained = sorted.slice(0, MAX_JOBS);
  const retainedIds = new Set(retained.map((job) => job.id));
  for (const job of sorted) {
    if (!protectedIds.has(job.id) || retainedIds.has(job.id)) {
      continue;
    }
    // Swap the protected job in for the oldest job that is not protected;
    // only when every retained job is protected does the cap give way.
    let displacedIndex = -1;
    for (let index = retained.length - 1; index >= 0; index--) {
      if (!protectedIds.has(retained[index].id)) {
        displacedIndex = index;
        break;
      }
    }
    if (displacedIndex === -1) {
      retained.push(job);
    } else {
      retainedIds.delete(retained[displacedIndex].id);
      retained[displacedIndex] = job;
    }
    retainedIds.add(job.id);
  }
  return retained.sort(byNewestFirst);
}

function removeFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

// The effective status of an index member (design §6.5): its job JSON when
// that is readable and names the same id, the index copy when there is no
// JSON, and "unknown" otherwise. Unknown members are never pruned.
const EFFECTIVE_FIELDS = ["status", "phase", "pid", "completedAt", "threadId", "turnId", "summary", "errorMessage", "failure"];

function readEffective(stateDir, job) {
  let raw;
  try {
    raw = fs.readFileSync(jobFileAt(stateDir, job.id), "utf8");
  } catch (error) {
    return error?.code === "ENOENT" ? { source: "index" } : { source: "unknown" };
  }
  try {
    const record = JSON.parse(raw);
    if (record && record.id === job.id && typeof record.status === "string") {
      return { source: "json", record };
    }
  } catch {
    // unreadable: unknown
  }
  return { source: "unknown" };
}

// Field values from two separately parsed files: objects (failure) compare by content.
function sameValue(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function applyEffective(job, effective) {
  if (effective.source !== "json") {
    return job;
  }
  let next = job;
  for (const field of EFFECTIVE_FIELDS) {
    if (Object.hasOwn(effective.record, field) && !sameValue(effective.record[field], job[field])) {
      next = next === job ? { ...job } : next;
      next[field] = effective.record[field];
    }
  }
  return next;
}

function renameUnderLock(tempFile, target, ctx) {
  try {
    ctx.lock.assertOwned(ctx.handle);
    fs.renameSync(tempFile, target);
  } catch (error) {
    fs.rmSync(tempFile, { force: true });
    throw error;
  }
}

/**
 * Internal save; the caller holds the state lock (ctx). Commit before prune
 * (design §6.3): the index is renamed into place first, and only then are the
 * artifacts removed of exactly the jobs the prune dropped from the index read
 * under this lock. A crash in between leaves orphans, never an index entry
 * without its files.
 */
function saveStateLocked(stateDir, state, ctx) {
  const current = loadStateAt(stateDir);
  ensureStateDirAt(stateDir);
  let jobs = state.jobs ?? [];
  const protectedIds = new Set();
  if (jobs.length > MAX_JOBS) {
    // Only a commit that would prune needs the effective status (§6.5).
    jobs = jobs.map((job) => {
      const effective = readEffective(stateDir, job);
      if (effective.source === "unknown") {
        protectedIds.add(job.id);
        return job;
      }
      return applyEffective(job, effective);
    });
  }
  const nextJobs = pruneJobs(jobs, protectedIds);
  const nextState = {
    version: STATE_VERSION,
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: nextJobs
  };

  const stateFile = stateFileAt(stateDir);
  const tempFile = `${stateFile}.tmp.${process.pid}`;
  fs.writeFileSync(tempFile, `${JSON.stringify(nextState, null, 2)}\n`, "utf8");
  renameUnderLock(tempFile, stateFile, ctx);

  const retainedIds = new Set(nextJobs.map((job) => job.id));
  const offeredIds = new Set(jobs.map((job) => job.id));
  for (const job of current.jobs) {
    if (retainedIds.has(job.id) || !offeredIds.has(job.id)) {
      continue;
    }
    try {
      removeJobFile(jobFileAt(stateDir, job.id));
      removeFileIfExists(job.logFile);
    } catch (error) {
      stderrf`state: committed; cleanup failed for job ${job.id} (${error?.code ?? error?.message})\n`;
    }
  }
  return nextState;
}

// Replacing the index with a snapshot read outside the lock loses jobs that
// other writers added meanwhile, so saveState is internal (design §6.4).
// Change the index with updateState, which reads it under the lock.
function saveState(cwd, state) {
  return withStateLock(cwd, (ctx) => saveStateLocked(ctx.stateDir, state, ctx));
}

// Tests only: write a full index (prune behaviour) under the lock.
export const __saveStateForTest = saveState;

export function updateState(cwd, mutate) {
  return withStateLock(cwd, (ctx) => {
    const state = loadStateAt(ctx.stateDir);
    mutate(state);
    return saveStateLocked(ctx.stateDir, state, ctx);
  });
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...jobPatch
      });
      return;
    }
    state.jobs[existingIndex] = {
      ...state.jobs[existingIndex],
      ...jobPatch,
      updatedAt: timestamp
    };
  });
}

// indexExtra: fields set on the index entry only, after the record (for the
// index copy of a restored job, which clears completedAt and cancelledAt).
export function updateJobRecord(cwd, jobId, mutate, indexExtra = null, lockOptions = {}) {
  return withStateLock(cwd, (ctx) => {
    const jobFile = jobFileAt(ctx.stateDir, jobId);
    let existing = null;
    try {
      existing = readJobFile(jobFile);
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }

    const nextJob = mutate(existing);
    if (nextJob == null) {
      return existing;
    }

    // The job JSON first, then the index (design §6.5).
    writeJobFileLocked(ctx.stateDir, jobId, nextJob, ctx);
    const state = loadStateAt(ctx.stateDir);
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobId);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...nextJob,
        ...(indexExtra ?? {})
      });
    } else {
      state.jobs[existingIndex] = {
        ...state.jobs[existingIndex],
        ...nextJob,
        ...(indexExtra ?? {}),
        updatedAt: timestamp
      };
    }
    saveStateLocked(ctx.stateDir, state, ctx);
    return nextJob;
  }, lockOptions);
}

export function assignJobWorkerPid(cwd, jobId, pid) {
  let assigned = false;
  const job = updateJobRecord(cwd, jobId, (existing) => {
    if (!existing || isTerminalJobStatus(existing.status)) {
      return null;
    }
    assigned = true;
    return {
      ...existing,
      status: existing.phase === "spawning" ? "queued" : existing.status,
      phase: existing.phase === "spawning" ? "queued" : existing.phase,
      pid
    };
  });
  return { assigned, job };
}

function reconcileJobWorkerStateAt(stateDir, job) {
  if (
    !isWaitingJobStatus(job.status) ||
    !Number.isInteger(job.pid) ||
    job.pid <= 0 ||
    isProcessAlive(job.pid)
  ) {
    return { outcome: "unchanged", job };
  }

  const jobFile = jobFileAt(stateDir, job.id);
  try {
    const storedJob = readJobFile(jobFile);
    if (isTerminalJobStatus(storedJob.status)) {
      return {
        outcome: "terminal",
        storedJob,
        job: {
          ...job,
          status: storedJob.status,
          phase: storedJob.phase ?? storedJob.status,
          pid: storedJob.pid ?? null,
          completedAt: storedJob.completedAt ?? job.completedAt,
          updatedAt: storedJob.updatedAt ?? storedJob.completedAt ?? job.updatedAt,
          ...(Object.hasOwn(storedJob, "threadId") ? { threadId: storedJob.threadId } : {}),
          ...(Object.hasOwn(storedJob, "turnId") ? { turnId: storedJob.turnId } : {}),
          ...(Object.hasOwn(storedJob, "summary") ? { summary: storedJob.summary } : {}),
          ...(Object.hasOwn(storedJob, "errorMessage") ? { errorMessage: storedJob.errorMessage } : {}),
          ...(Object.hasOwn(storedJob, "failure") ? { failure: storedJob.failure } : {})
        }
      };
    }
  } catch {
    // Fall through: an absent or unreadable job file cannot prove completion.
  }

  const completedAt = nowIso();
  return {
    outcome: "failed",
    job: {
      ...job,
      status: "failed",
      phase: "failed",
      pid: null,
      completedAt,
      updatedAt: completedAt,
      errorMessage: UNREPORTED_PROCESS_EXIT_MESSAGE
    }
  };
}

export function reconcileJobWorkerState(cwd, job) {
  return reconcileJobWorkerStateAt(resolveStateDir(cwd), job);
}

function workerGone(job) {
  return isWaitingJobStatus(job.status) && Number.isInteger(job.pid) && job.pid > 0 && !isProcessAlive(job.pid);
}

// Every member's JSON is read: a file time cannot tell whether the index holds
// it (an unrelated commit makes state.json newer than a lagging job file).
function needsReconcile(stateDir, job) {
  if (workerGone(job)) {
    return true;
  }
  const effective = readEffective(stateDir, job);
  if (effective.source === "unknown") {
    return false;
  }
  const next = applyEffective(job, effective);
  return next !== job || workerGone(next);
}

// Reconcile under the lock, on the effective status of every member (design
// §6.2, §6.5): a waiting job whose worker is gone becomes failed (JSON first,
// then the index); an index that lags behind its JSON is brought up to date.
function reconcileUnderLock(cwd, resolved = null) {
  return withStateLock(cwd, (ctx) => {
    const state = loadStateAt(ctx.stateDir);
    state.jobs = state.jobs.map((job) => {
      const effective = readEffective(ctx.stateDir, job);
      if (effective.source === "unknown") {
        return job;
      }
      let next = applyEffective(job, effective);
      if (workerGone(next)) {
        const completedAt = nowIso();
        const failed = {
          status: "failed",
          phase: "failed",
          pid: null,
          completedAt,
          updatedAt: completedAt,
          errorMessage: UNREPORTED_PROCESS_EXIT_MESSAGE
        };
        if (effective.source === "json") {
          writeJobFileLocked(ctx.stateDir, job.id, { ...effective.record, ...failed }, ctx);
        }
        next = { ...next, ...failed };
      }
      return next;
    });
    return saveStateLocked(ctx.stateDir, state, ctx).jobs;
  }, {}, resolved);
}

// Snapshot only: use the current job record and worker outcome without
// taking a lock, creating admission, or persisting reconciliation.
function readOnlyJobsAt(stateDir, jobs) {
  return jobs.map((job) => {
    const effective = readEffective(stateDir, job);
    if (effective.source === "unknown") return job;
    return reconcileJobWorkerStateAt(stateDir, applyEffective(job, effective)).job;
  });
}

export function listJobsReadOnly(cwd) {
  const stateDir = resolveStateDir(cwd);
  return readOnlyJobsAt(stateDir, loadStateAt(stateDir).jobs);
}

export function listJobs(cwd) {
  const resolved = resolveWorkspaceState(cwd);
  const state = loadStateAt(resolved.stateDir);
  // Lock-free first look: only take the lock when something needs a change.
  if (!state.jobs.some((job) => needsReconcile(resolved.stateDir, job))) {
    return state.jobs;
  }
  try {
    return reconcileUnderLock(cwd, resolved);
  } catch (error) {
    if (!(error instanceof StateLockUnavailable || error instanceof StateLockTimeout)) {
      throw error;
    }
    // Reading never depends on the lock: show the effective status of every
    // job without writing, and say why nothing was reconciled.
    stderrf`state: job list not reconciled (${error.message})\n`;
    return readOnlyJobsAt(resolved.stateDir, state.jobs);
  }
}

export function setConfig(cwd, key, value) {
  return updateState(cwd, (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  });
}

export function getConfig(cwd) {
  return loadState(cwd).config;
}

// Job files are read lock-free by concurrent processes (most critically the
// freshly spawned task worker polling every 25ms in waitForStoredJob), so the
// write must be atomic: a plain writeFileSync exposes half-written JSON and a
// reader that catches that window dies on JSON.parse before ever starting the
// job ("Process exited without reporting.", observed 2026-07-29).
export function writeJobFile(cwd, jobId, payload) {
  const stateDir = resolveStateDir(cwd);
  ensureStateDirAt(stateDir);
  const jobFile = jobFileAt(stateDir, jobId);
  const tempFile = `${jobFile}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  fs.renameSync(tempFile, jobFile);
  return jobFile;
}

// The same write for an existing record, under the state lock: the rename
// only happens while this process still owns the lock (design §6.2).
function writeJobFileLocked(stateDir, jobId, payload, ctx) {
  ensureStateDirAt(stateDir);
  const jobFile = jobFileAt(stateDir, jobId);
  const tempFile = `${jobFile}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameUnderLock(tempFile, jobFile, ctx);
  return jobFile;
}

export function readJobFile(jobFile) {
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}

function removeJobFile(jobFile) {
  if (fs.existsSync(jobFile)) {
    fs.unlinkSync(jobFile);
  }
}

// Pure path helpers: they create nothing, so a read that only looks up a job
// file leaves the state root as it was (#1916). A writer calls ensureStateDir.
export function resolveJobLogFile(cwd, jobId) {
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export function resolveJobFile(cwd, jobId) {
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}
