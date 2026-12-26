# Changelog

## 1.0.7-sjotie.41 (fork, Factory #7292, #5111; 2026-12-26)

- On macOS a compaction no longer blocks Codex state writes when the session has moved to a subfolder.
  Claude records the current folder in the receipt of the compaction, and the plugin compared it with the
  folder the session started in, so every later Codex command was refused until a resume or restart. The
  `Stop` and `SessionEnd` hooks now also work from a subfolder, so the session's jobs end with it. Session,
  transcript, state root, attempt and capability are still checked, and another repository is still refused.

- On Linux the `SessionStart` hook seals the state lock of the session's working folder. The first Codex
  command in a new folder no longer times out inside Claude's sandbox (its own PID namespace) with "the
  seal needs state-lock seal --declare-cross-namespace". It works there only when the plugin's state lies
  outside Claude's plugins folder: in the normal place Claude Code mounts the state read-only and the
  command ends with `EROFS`. The README ("Timed out waiting for state lock") says what to do. The hook uses the normal lock
  route, waits at most about 0.5 s for the lock, does nothing on a sealed fence or in a nested PID
  namespace, and never fails the start of a session: a problem goes to stderr. The rules of the lock are
  unchanged.
- A session start with this version, without any Codex command, now shuts out plugin versions sjotie.22
  and older in that folder on Linux: they cannot pass the fence, so their state writes fail after about
  10 s, and an old worker that still runs cannot store its result. Before, that began at the first state
  change of a newer version. Let old jobs finish, or update, before you start a session there.
- The hook gives `git rev-parse` at most 3 s to name the workspace root. After that it writes one line to
  stderr, seals nothing and lets the session start; the next start tries again. Hook input without `cwd`
  in a deleted working folder no longer ends the hook with exit 1. (Linux; the macOS admission route has
  no such limit.)
- The hook and `state.mjs` belong to the admission code, so on macOS a proof made with `--local-receipt`
  lapses with this change and has to be made again: run the command in the README, "A new Claude Code
  version on macOS", once per Claude Code binary, in a clean checkout of the release that is installed.
  Released versions are not affected.

## 1.0.7-sjotie.40 (fork, Factory #9416; 2026-12-22)

- A Claude Code version that this release does not list can be proven on the machine itself, without a
  plugin release: a fully green `tests/fenced-lock/macos-d-pty-probe.py --local-receipt` writes one file
  to `~/.codex-companion/provider-receipts/`, and the plugin then admits exactly that binary. The
  `SessionStart` hook measures the running binary (only when such a proof exists) and puts its sha256 in
  the output Claude records; consumers still never look at processes. A red run writes nothing. A receipt
  counts for nothing when its content no longer matches its file name, and lapses when the admission
  code (`ADMISSION_CODE` in `local-receipts.mjs`) or the released proof script changes. Released
  versions keep going by `provider-receipts.json` alone.
- `scripts/provider-receipt.mjs check --claude <path>` says, by the same code, whether the plugin admits
  a binary, by which list and why not.
- The refusal and the SessionStart notice name the reason and the local proof as the way out.
- The proof script runs Claude with the auto-updater off (#9458) and is bound to the release by its
  sha256 (`proofScript` in `provider-receipts.json`).

## 1.0.7-sjotie.39 (fork, Factory #9348; 2026-12-22)

- Claude Code 2.1.354 darwin/arm64 is a proven provider version: native receipt proof on that exact
  binary (249230c5…, the same bytes as the Claude Code that claude-agent-sdk 0.3.354 bundles)
  (`docs/releases/claude-code-2.1.354-receipt-evidence.json`). evidenceCommit is the version-bump commit
  of this release on main, so the proof covers the product as shipped, including the #6684 state-lock
  fixes that landed on main after sjotie.38 (`session-admission.mjs`, `state.mjs`).

## 1.0.7-sjotie.38 (fork, Factory #7145; 2026-11-25)

- Claude Code 2.1.332 darwin/arm64 is a proven provider version: native receipt proof on that exact
  binary (5b8214f8…), all 26 checks green, no proof in model input, latency manual compact 131 ms and
  auto compact 119 ms (`docs/releases/claude-code-2.1.332-receipt-evidence.json`, Factory job
  20261125-200414-receipt-2-1-332-r7-bc38). evidenceCommit c9f594e is the parent of this release:
  `plugins/` there is byte-identical to sjotie.37 (`git diff a5ee6e8 c9f594e -- plugins/` is empty);
  since sjotie.37 only tests and the proof harness changed (#5091 test commits, this harness).
- Proof harness (`tests/fenced-lock/macos-d-pty-probe.py`) for 2.1.332, which made auto mode the
  default and reads an auto-compact window below 100k as 100k: Claude runs with
  `--permission-mode dontAsk` and allow rules that name the absolute node path; a refused /d-probe is
  resent once with a fresh attempt id passed as the command argument, recorded in
  `summary.probeRetries`, and every probe file must belong to exactly one accepted attempt
  (`probeFilesAttributed`); `--auto-window` defaults to and requires at least 100000 and
  `autoWindowUsed` fails on Claude's window warning in the PTY logs; `--max-fills` defaults to 150.
  Reviewed by GPT-6.2 Sol (5 rounds, GO on c9f594e).

## 1.0.7-sjotie.37 (fork, Factory #6484; 2026-11-21)

- Claude Code 2.1.328 darwin/arm64 is a proven provider version: native receipt proof on that exact
  binary (e8554719…), all 24 checks green, no proof in model input, latency manual compact 202 ms and
  auto compact 170 ms (`docs/releases/claude-code-2.1.328-receipt-evidence.json`, Factory job
  20261120-230456-receipt-2-1-328-fbb9). evidenceCommit 23eb972 (sjotie-integration) has the same
  product and harness bytes as sjotie.36 (`git diff cbc8aaf 23eb972 -- plugins/ tests/fenced-lock/`
  is empty). Since the Mac moved to 2.1.328 on 2026-11-19 (#6445) every macOS state write
  (rescue, review, setup) refused.

## 1.0.7-sjotie.36 (fork, Factory #5266; 2026-11-16)

- Fix: on macOS `codex:rescue` refused in a fresh session with "CODEX_COMPANION_LOCK_ADMISSION is
  empty: the hook did not complete" when Claude Code cancelled the SessionStart hook at its 5 s
  timeout (the upstream default). The hook scans processes twice and runs `lsof` per plugin process
  it finds, and in a burst of session starts the other starting hooks are such processes: 8 at once
  took 5.3-5.6 s each. The timeout is now 30 s. A cancelled hook still grants nothing.
- The refusal now says what Claude recorded for that hook in the transcript: cancelled at its
  timeout and how long it ran, or the hook's own failure and stderr (such as `state-lock stop-old`).
  Text only; admission, refusal classes and the receipt check are unchanged.
  Reviewed GO (GPT-6.1 Sol, high) on 77fc2e6; its P3 (wording after a last recorded success) is fixed
  in the next commit.

## 1.0.7-sjotie.35 (fork, Factory #4212; 2026-11-15)

- Fix: `task --resume-last` from a new workroot of the same Claude session no longer fails silently
  with "No previous Codex task thread": nothing is chosen automatically across workspace roots, but
  the error now lists this session's finished task threads in its other roots (thread id, root,
  time, status; read-only, bounded) and says to use `--resume-thread <id>`.
- All text read from other roots' state (paths, fields) is treated as untrusted on every stderr and
  state-lock output route: one stderr writer (`lib/stderr-writer.mjs`) escapes control, format and
  line-separator characters, line feeds included. `fenced-lock.mjs` stays byte-equal to the core copy.

## 1.0.7-sjotie.34 (fork, Factory #3280; 2026-11-14)

- Messages only: what `wait` and resume do is unchanged. `wait <id>` that finds no job file now says
  which workspace it looked in (job state is kept per workspace root) and, when the
  job exists in another workspace root, which one to run it from (read-only lookup of the user's own state
  directories, only on that failure path). A resume refused
  because a task of the same Claude session still runs now says that this blocks
  resuming and names `wait <id> --timeout 480` and `cancel <id>` as the ways on.

## 1.0.7-sjotie.33 (fork, Factory #5520; 2026-11-12)

- Fix: the app-server child no longer dies with `invalid transport in
  mcp_servers.claude-peers-convex` on a host whose Codex config does not define
  the peers server (surface-omarchy has no `~/.codex/config.toml`). The
  `enabled=false` peers opt-out is now passed only when Codex itself knows that
  server (`codex mcp get`, exit code only, output discarded; an error, timeout or
  old Codex means unknown and leaves the opt-out out; `PEERS_DISABLE=1` stays).
  Reviewed GO (GPT-6.1 Sol) on 894552f; the later commits are tests and a comment.
  Known follow-ups (Factory #5520 todos): more test cases, and the synchronous
  probe can block a cold start for up to 15 s.

## 1.0.7-sjotie.32 (fork, Factory #5266; 2026-11-10)

- Claude Code 2.1.321 darwin/arm64 is a proven provider version: native
  receipt proof on that exact binary (abc9feee…), all 24 checks green, no
  proof in model input (`docs/releases/claude-code-2.1.321-receipt-evidence.json`,
  evidenceCommit 82283d3, the product bytes of sjotie.31). Since the Mac moved
  to 2.1.321 on 2026-11-09 every macOS state write (rescue, review, setup)
  refused.
- macOS: an unlisted Claude Code version now refuses state writes with
  `provider version unproven (claude-code <version> on <platform>/<arch>)`,
  definitively, instead of `latest provider receipt not proven`. With an
  unproven version the merged SessionStart context record was read as the
  latest receipt, so the message hid the cause and its route (seen live on
  2.1.321). Only the reason changes: every such case refused before.
- macOS: the SessionStart notice for an unproven running version also reads
  the version from `AI_AGENT`. In stream-json mode (how Factory runs Claude) a
  hook gets no `CLAUDE_CODE_EXECPATH`, so the notice never appeared there.
- macOS: a state write for another workspace than the one the session started
  in (for example `task --cwd <other worktree>`), or from a shell without the
  SessionStart export, adds why to the refusal. It still refuses (#1916).

## 1.0.7-sjotie.31 (fork, Factory #5241; 2026-11-09)

- The hook that rewrites the session env file follows a symlink to its real
  target, writes under an exclusive lock and reads its own content back before
  it reports success. A lock older than 30 s is moved aside and cleaned up
  without racing another writer; Windows renames are retried.

## 1.0.7-sjotie.30 (fork, Factory #5081; 2026-11-08)

- Long temporary paths use a short private broker session directory instead
  of failing with an opaque Unix-socket EINVAL. The fallback root is checked
  for its owner, mode 0700 and absence of symlinks; shutdown and orphan cleanup
  cover these sessions too.
- Socket paths are checked by UTF-8 byte length for the macOS and Linux limits.
  When the fallback is unavailable, the error names the original path, byte
  count, limit and fallback failure.
- Includes regression coverage for fallback binding and cleanup, unavailable
  storage, real symlinks, unsafe permissions and foreign owners.

## 1.0.7-sjotie.29 (fork, Factory #5075; 2026-11-08)

- A worker's final result publication keeps its bounded admission wait when
  a pending SessionStart is followed by a busy lock or an unclassified lock
  timeout. Previously that handover could stop publication after the ordinary
  ten-second deadline, leaving the result only in the job log. The original
  admission deadline is preserved; definitive refusals still stop immediately.
- Based on sjotie.28 (`0ee91a3`), with the reviewed publication fix through
  `5ad7f6d`. Includes deterministic coverage of transient admission followed
  by BUSY, deadline expiry, disabled admission waiting and immediate refusals.
  The separate macOS full-suite admission-fixture issue (#5068) remains open.

## 1.0.7-sjotie.28 (fork, Homebase #1916; 2026-11-08)

Native proof on darwin/arm64 with Claude Code 2.1.308:
`docs/releases/sjotie.28-notice-evidence.json` (proven: silent, writes and
rescue admitted; unproven: the notice with its route, writes and rescue
refused; both at startup and on resume after an update).

- macOS: when the running Claude Code (native install) is not a proven
  provider version, SessionStart now says so to the user (`systemMessage`)
  and to the agent (one additional-context line), naming the version and the
  route to a fix (a malformed manifest is named as such), once per new
  capability (not on compact). Only the running binary's own
  `versions/<version>` path counts; a launcher symlink is not followed, since
  its target can already be a newer binary than the one running. A version
  proven only on another platform/arch is named as such. Nothing is admitted
  by it; the proven route's output is unchanged.
- `tests/fenced-lock/macos-d-pty-probe.py --prepare-candidate` is the receipt
  proof for a new version in one command: the candidate entry lives only in
  the run's own plugin copy; only a fully green run writes the measured
  fixtures (including the merged context record), the evidence and the
  completed entry to the checkout, after checking the entry's commit and
  hashes, as one serialized commit under a flock on the manifest's directory
  (a second publication waits 30 s, then refuses). A manifest that changed
  during the run, a version already listed, an existing fixture or evidence
  file, or a target directory outside the checkout (symlink) fails the run
  with nothing written. SIGTERM/SIGHUP/SIGINT are only recorded meanwhile:
  before the commit they roll back, during it they are handled after it with
  the publication complete. A rollback removes only files that are still the
  ones this run created. A red, failed or killed run leaves the checkout
  untouched; SIGKILL during publication can leave the new files or temps,
  which the next run names at its start. macOS and Linux only.

## 1.0.7-sjotie.27.1 (fork, Homebase #1916; 2026-11-08)

- macOS: state writes work again in real profiles. Claude Code merges the
  additionalContext of every SessionStart hook into one
  `hook_additional_context` record; with any second hook that gives context
  (every real profile here) the receipt check took that record as the latest
  receipt and refused with `latest provider receipt not proven`. A non-empty
  array of strings is now context; a lone string, an empty array or a
  non-string member still refuses, and the record never grants. Measured on
  2.1.308: the native probe now runs with a second context hook and checks
  that the context is merged (on resume Claude keeps only new context lines).

## 1.0.7-sjotie.27 (fork, Homebase #1916; 2026-11-08)

- Reading the job list no longer creates the state `jobs/` directory
  (Homebase #1916, Sol P3 on sjotie.24). `resolveJobFile` and
  `resolveJobLogFile` only compute a path; the writers (`writeJobFile`, the
  locked job write, `createJobLogFile`) create the directory themselves. A
  `status` or list over an index whose jobs need no reconciliation leaves the
  state root byte-for-byte as it was; a missing `jobs/` after such a call is
  normal. Reconciling a job (for example a dead worker) still writes under the
  lock, as before.
- macOS: Claude Code 2.1.308 on darwin/arm64 is a proven provider version
  (`provider-receipts.json`). Since the Mac moved to 2.1.308 every state write
  (rescue, review, setup) refused with `provider version unproven`. Evidence:
  `docs/releases/claude-code-2.1.308-receipt-evidence.json`, from the native
  probe, which now also covers `/clear`, resume, exit-one, killed and partial
  SessionStart completions and checks that no proof reaches model input.

## 1.0.7-sjotie.26 (fork, Homebase #4648; 2026-11-03)

- A command that starts work (`task`, `review`, `adversarial-review`) checks
  the state lock fence once, up front. If old plugin processes from before the
  fence hold the seal, it waits for them, up to 60 s in total
  (`CODEX_COMPANION_SEAL_WAIT_MS`, `0` switches the wait off), and says on
  stderr what it waits for. When it still fails, the error names each such
  process with its user, parent, age and working directory, says they are
  alive by pid and start time (not stale), and gives the two routes: wait, or
  `state-lock stop-old` (Homebase #4648). Nothing later in the run waits, and a
  caller that paces its own attempts (the final publication of a job) keeps the
  plain lock behaviour.

## 1.0.7-sjotie.25 (fork, Homebase #4653; 2026-11-03)

- The direct app-server client reads JSONL by `\n` only. It used
  `node:readline`, which also splits on U+2028/U+2029; `JSON.stringify` leaves
  those unescaped, so a long reply containing one was cut in the middle of a
  string and failed with "Failed to parse codex app-server JSONL: Unterminated
  string". A long line is now buffered across chunks and parsed whole, a last
  line without newline is flushed at stream end, and a line above 64 Mi
  characters fails with an error that names its size.
- A direct app-server child whose `initialize` fails is now closed instead of
  left running.

## 1.0.7-sjotie.24 (fork, Homebase #1762 and #1916; 2026-11-02)

- The shared broker starts without `FACTORY_PROC_TAG` (Homebase #1762). A
  Factory host stops every process carrying a session's tag when that session
  closes, unloads or restarts; with the tag of the session that happened to
  start it, closing that session would stop the broker under another
  session's running task.
- A disabled Stop review gate only reads effective job status for running-task
  notices; it no longer requires macOS admission or reconciles state.
  An enabled gate still requires the current SessionStart receipt before
  reconciliation or review. Missing admission skips the review and allows
  Stop, with a systemMessage warning. State writes stay refused. Missing
  transcripts report unproven admission.
- Retired generation-transport harnesses run only with the byte-exact pre-D
  session-admission source (git blob 4155409a, ref 258047fb); all other
  sources stop before running the harness.
- Document `CLAUDE_CONFIG_DIR` as trusted input selecting the transfer project
  root, with root and source both resolved through symlinks at check time.

## 1.0.7-sjotie.23 (fork, Homebase #1916; 2026-10-21)

- The state lock is a kernel lock (`state.lock.db`, SQLite `BEGIN EXCLUSIVE`)
  behind a fence directory `state.lock/`. A dead holder releases it at once,
  so no process judges another's lock stale or removes it, and a release only
  ever drops the caller's own lock. Needs Node.js 22.13 or later (`node:sqlite`);
  on an older Node the plugin refuses to change state instead of racing.
- Old plugin processes cannot pass the fence; the fence is sealed only once
  every old process from before it has ended. `codex-companion state-lock`
  (status, drain-check, adopt-legacy, seal, stop-old, unfence) shows and
  resolves every waiting state; see README, Troubleshooting.
- Job records: the index is committed before old artifacts are pruned, every
  rename checks that the lock is still held, and prune and reconcile read the
  status from the job file, so a cancel or restore is never overwritten by a
  stale snapshot.
- `/codex:setup` reports the state lock and asks for Node.js 22.13 when it is
  missing.
- Native Windows is unsupported: state writes for jobs and configuration are
  refused. This includes Factory Claude sessions when they load the plugin.
- Source metadata pins the byte-equal module to its factory-core source
  commit (`fenced-lock.source.json`).
- macOS session transport, design D: a stable session capability survives a
  successful compact, so Bash and running workers keep working; startup,
  resume and clear replace it and SessionEnd revokes it. Every SessionStart
  attempt has its own id (compare-and-set), and Stop/SessionEnd activations
  stay bound to their attempt. A worker logs its final output before it
  publishes, and only that final publication waits (bounded) across a
  pending SessionStart. Proven Claude Code versions are data
  (`provider-receipts.json`), matched on version, platform and architecture.
  The exported envelope is wire version 3 and no longer carries a source;
  version 2 envelopes refuse.

## 1.0.7-sjotie.22 (fork, Homebase #1822)

- `state.lock` is published with its PID already in it (written to a private
  file and linked into place). A writer that arrived between the create and the
  PID write read an empty lock as stale, took it from a live owner, and one of
  the two then dropped the other's job from the index and deleted its files.
  Where hard links are unsupported (EPERM, ENOTSUP, EXDEV, ENOSYS, EINVAL) the
  old direct create is used, with the old race.

## 1.0.7-sjotie.21 (fork, Homebase #1997)

- `ensureBrokerSession` asks a stale idle broker to shut down before it opens
  its own readiness connection. The readiness probe could still be connected
  when the shutdown request arrived, so the broker rejected its own refresh as
  busy (flaky under CPU load). A genuinely busy broker is still preserved and
  the busy guard is unchanged.

## 1.0.7-sjotie.20 (fork, Homebase #1924)

- Subagent names remain in task logs when `thread/started` or
  `thread/name/updated` arrives before the `turn/start` response. Buffered
  notifications now use the same routing as live notifications; unrelated
  threads and stale turns are still excluded from the captured output.

## Unreleased (fork, Homebase #1796)

- Codex children started by the companion no longer get the ChatGPT apps
  (connectors, the `codex_apps` MCP server) of the logged-in account. The
  `apps` feature is stable and on by default in codex 0.162.1, also with an
  own `CODEX_HOME` or `--ignore-user-config`, so a background run could call a
  live connector app. Every app-server child now starts with
  `-c features.apps=false` next to the peers override; that wins over
  `[features] apps = true` in config.toml and leaves local `mcp_servers`
  working. There is no per-run app allowlist (see `scripts/lib/app-policy.mjs`)
- a broker is only reused when it reports the current app policy
  (`apps:deny-v1`) on `initialize` and in `broker.json`. A broker from an
  older plugin, or one handed in via `CODEX_COMPANION_APP_SERVER_ENDPOINT`
  that does not report it, is not reused: the request runs on a direct
  app-server and stderr says why. A busy legacy broker is no longer kept in
  use either; an idle one is replaced as before. Only `/codex:cancel` still
  reaches a legacy broker, to interrupt a turn it runs. `/codex:setup` and
  `/codex:status` name the broker's app policy
- MCP elicitations are no longer accepted blindly. Form elicitations from a
  local MCP server are still accepted; anything from `codex_apps`, URL
  elicitations and unknown modes are declined

## Unreleased (fork, Homebase #1795)

- a failed Codex turn now reports Codex's own error. The task, review and
  adversarial-review results (JSON, text, stored job, `status`, `wait`,
  `result`) carry `failure` (`class`, `type`, `code`, `message`, `details`,
  `classifiedFrom`) and `incomplete: true`; the last intermediate message is
  shown only as "NOT a final report" after the error. `failure.class` is
  `provider_safety_block` (exact `cyberPolicy` error type, or the literal
  provider sentence, marked `classifiedFrom: "message-text"`), `provider_error`,
  `interrupted`, `turn_failed` (failed without error text) or `runner_error`.
  Nothing is retried, rephrased or rerouted automatically. Errors from
  subagent threads and retryable errors no longer count against a completed
  turn, and a later success clears an earlier failure on the same job
- the failed turn's own error wins over an earlier error notification (an
  empty notification no longer hides it; a useful earlier one is used only when
  the final error is absent or empty). Stored jobs with the legacy `error`
  status get the same "NOT a final report" wrapper as `failed`. `status` shows
  the error text of failed records that have no structured failure, labelled
  `failure:unknown_failure`. A cancelled run no longer reports an earlier
  attempt's failure, and its output is labelled incomplete
- under CPU load a failed turn could still end as a clean success (exit 0, no
  `failure`): the end of a turn without `turn/completed` was inferred 250 ms
  after the final answer, while the synchronous job-file writes or a stall
  kept the provider error unread in the pipe. The inference now reads pending
  data first, measures its delay at the moment it decides and waits again
  after a stall (at most three times), and an inferred end after a final
  error is `failed`. A stall is logged as "Quiet period interrupted by a N ms
  stall"

## 1.0.7-sjotie.15 (fork)

- SessionEnd no longer forgets a session's tasks. It used to drop every job of
  the ending session, so a session resumed under the same id (Factory host
  restart, `claude --resume`) got "No previous Codex task thread was found for
  this repository." on its next `--resume-last` (Homebase #1576). SessionEnd
  still stops the session's queued and running jobs, but now records them as
  cancelled ("Stopped because the Claude session ended.") with their thread
  id, and keeps finished jobs until the 50-job prune. `--resume-last` after a
  resume continues the thread that was last in use, not an older one

## 1.0.7-sjotie.13 (fork)

- the shared broker no longer keeps an orphaned turn alive. When the client
  that owns a running turn disappears (worker SIGTERM/SIGKILL, host restart,
  SessionEnd cleanup), the broker waits a grace period
  (`CODEX_COMPANION_BROKER_ORPHAN_GRACE_MS`, default 10 s: real Codex sends
  `turn/completed` ~0.3-0.5 s after the final answer, when the companion has
  already inferred completion and left), then sends `turn/interrupt` for a
  turn still running on that client's threads and retires once idle, instead
  of after the 5-minute idle timeout. Codex's app-server keeps a thread loaded
  (and its `~/.codex/thread-writer-locks/<thread>.lock`) until it exits, so
  before this every other app-server — the direct fallback, `codex resume`, a
  fresh broker — was refused with "already has an active writer" (Homebase
  #398). Turns of clients that are still connected are left alone
- a client that disconnects before its `turn/start` is answered no longer
  leaves the broker permanently busy. The broker used to claim the stream for
  the closed socket, so every later request got "broker busy", fell back to a
  direct app-server and hit the same writer lock until the broker was killed

## 1.0.7-sjotie.12 (fork)

- rescue agent + runtime skill now strip delegation-mechanics meta-text
  ("use codex:rescue", "invoke the rescue skill", model wishes in prose) from
  the forwarded task text. Leaked meta made Codex report "codex:rescue was
  not callable, so reviewed manually" inside an otherwise healthy Sol run,
  triggering a false silent-substitution alarm (VodafoneZiggo, 2026-07-29)

## 1.0.7-sjotie.11 (fork)

- job files are now written atomically (temp + rename, matching state.json).
  A freshly spawned task worker polls the job file every 25ms while
  `assignJobWorkerPid` rewrites it; catching that half-written window killed
  the worker on JSON.parse before the job ever started, and dead-worker
  reconciliation reported "Process exited without reporting." (observed on a
  VodafoneZiggo review run, 2026-07-29 — the sjotie.9 double-fork widened this
  pre-existing race window)
- `readStoredJob` treats a malformed job file as transient (retry) instead of
  crashing the reading process

## 1.0.7-sjotie.10 (fork)

- await-task: the `run_in_background` fallback is now explicitly main-session
  only. A subagent whose final message is its only transport must stay in a
  synchronous bounded-wait loop until the job is terminal — ending its turn
  with the job still running delivered silence to the caller (reported by the
  mcp-spec session, 2026-07-29)
- rescue agent + await-task: failed/aborted jobs must be reported with job id,
  `threadId`, and the `~/.codex/sessions/.../rollout-*-<threadId>.jsonl`
  transcript path, so callers can recover Codex's partial findings instead of
  concluding the work is lost

## 1.0.7-sjotie.9 (fork)

- `task --background` now double-forks its detached worker through a
  short-lived `task-worker-spawn` launcher, re-parenting the worker to PID 1.
  This stops Claude Code's Bash-timeout tree kill from taking the worker down
  when a `task --background --wait` call outlives the 600s tool timeout
  (previously the job failed with "received SIGTERM before reporting a
  terminal result" while Codex itself was still healthy)
- rescue agent and runtime skills now document the re-attach contract: an
  aborted wait is not a task failure — resume with bounded
  `wait <job-id> --timeout 480` calls until the job is terminal

## 1.0.7-sjotie.8 (fork)

- long-running rescue work now stays in a plugin-owned detached worker instead
  of tying a foreground Codex process to Claude Code's background-subagent
  lifecycle
- tracked jobs synchronously persist a concrete terminal failure when the
  companion process exits early or receives SIGHUP, SIGINT, or SIGTERM; the
  existing dead-worker reconciliation remains the fallback for uncatchable exits
- detached tasks are registered before their worker starts, and malformed worker
  requests are terminalized through the same tracked-job contract
- added regression coverage for normal process exits, SIGTERM, pre-run worker
  failure, plugin-owned background routing, account-default model selection,
  and visible unsupported model fallback

## 1.0.7-sjotie.7 (fork)

- rescue forwarding now leaves model and effort unset unless the user explicitly
  selects them, so resumed threads keep their existing supported model
- explicit model overrides are checked against the active ChatGPT account's
  app-server model catalog; unavailable overrides fall back to the account
  default instead of failing `thread/start`, `thread/resume`, or `turn/start`
- added first-run-versus-resume regression coverage for the unsupported
  `gpt-5.6-codex` override that previously produced an immediate HTTP 400

## 1.0.7-sjotie.6 (fork)

- added the internal `codex:await-task` skill as the canonical waiting contract
  for any main session or subagent accompanying a Codex background task
- rescue/runtime/result guidance now loads that skill instead of duplicating
  job-state, truthful-monitoring, and result-forwarding instructions
- documented the state-path derivation and a pre-armed Claude background wait
  loop while keeping the companion CLI as the only status-state implementation
- made each wait poll reuse the status runtime's worker-liveness reconciliation,
  so a queued or running job with a dead PID fails within one poll interval

## 1.0.7-sjotie.5 (fork)

- added a job-JSON-backed `wait` command with explicit terminal statuses,
  registration grace, timeouts, stored result output, and meaningful exit codes
- background rescue tasks now use `task --background --wait`, so the forwarding
  subagent keeps a real blocking mechanism alive instead of promising later polls
- status/result/resume rendering now uses explicit terminal-state semantics;
  absence from a running-jobs list is never treated as completion

## 1.0.7-sjotie.4 (fork)

- model tiers revised: gpt-5.6-sol medium is now the default (its thoroughness
  is the point), sol high for large implementation work, luna medium stays for
  dirt-cheap quick exploration. Terra dropped from the tiers.

## 1.0.7-sjotie.3 (fork)

- codex-rescue agent now selects the Codex model itself (explicit user choice
  always wins): gpt-5.6-luna medium for very quick cheap exploration,
  gpt-5.6-terra medium as default for exploration and simple work,
  gpt-5.6-sol high for substantial/complex work.

## 1.0.7-sjotie.2 (fork)

- upstream PR #471 commit a6e501a: `task --write` now runs Codex with
  `danger-full-access` (full filesystem + network) instead of
  `workspace-write`, so write tasks can reach localhost services and
  browser tooling. Deliberate opt-in by Sjoerd; read-only default unchanged.

## 1.0.7-sjotie.1 (fork)

Fork of openai/codex-plugin-cc v1.0.6 with reviewed community PRs merged, aimed
at running multiple concurrent Codex tasks across Claude Code sessions:

- upstream PR #475: `task --resume-thread <id>` for explicit thread resume
  (plus id validation adopted from PR #344)
- upstream PR #460: state.json file lock + atomic writes (busy-spin replaced
  with `Atomics.wait` sleep)
- upstream PR #497 (commits f168a47 + 7fc8eff): dead-worker reconciliation
  (running jobs with a dead pid become failed), cancellation persisted before
  kill, `task --cwd` validation
- upstream PR #491: broker preserved across session exits (refcount +
  busy-shutdown rejection + turn completion race = ghost-task fix, idle
  self-reap)
- upstream PR #453: broker terminates when its app-server child exits
  (reapplied on top of #491)
- upstream PR #501: accept MCP elicitation requests
- version-based stale-broker refresh after plugin/codex upgrades (minimal
  reimplementation of that part of PR #471; busy brokers defer the refresh)

Deliberately skipped: #344 (silent env-var sandbox escalation), #492 (collapses
per-worktree isolation), #490/#457 (subsumed by #491), rest of #471.

## 1.0.0

- Initial version of the Codex plugin for Claude Code
