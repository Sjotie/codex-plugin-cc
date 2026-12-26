// Route 2 integration, with a deterministic ps fixture in child processes.
// The real, unfiltered hook + Claude sandbox route lives in macos-live.mjs.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { admissionCodeSha256 } from "../plugins/codex/scripts/lib/local-receipts.mjs";

const defaultRepo = process.env.FENCED_LOCK_SESSION_PRODUCT_ROOT ?? fileURLToPath(new URL("../", import.meta.url));
const CERT = "CODEX_COMPANION_LOCK_ADMISSION";
const options = { skip: process.platform === "win32" && "Windows unsupported" };
// Sanitized 2.1.301 record shapes; their hash is in provider-receipts.json.
const RECORDS = JSON.parse(fs.readFileSync(new URL("./fixtures/provider-receipts/claude-code-2.1.301.json", import.meta.url), "utf8"));
const fill = (shape, values) => JSON.parse(JSON.stringify(shape), (key, value) => typeof value === "string" && /^<[a-zA-Z]+>$/.test(value) ? values[value.slice(1, -1)] : typeof value === "string" ? value.replace(/<source>/, values.source) : value);

function fixture(t, repo = defaultRepo) {
  const hook = path.join(repo, "plugins/codex/scripts/session-lifecycle-hook.mjs");
  const state = pathToFileURL(path.join(repo, "plugins/codex/scripts/lib/state.mjs")).href;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hook-admission-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const envFile = path.join(root, "claude-env.sh");
  fs.writeFileSync(envFile, "");
  const transcript = path.join(root, "transcript.jsonl");
  fs.writeFileSync(transcript, "");
  const config = path.join(root, "config.json");
  fs.writeFileSync(config, "{}");
  const preload = path.join(root, "fixture.mjs");
  fs.writeFileSync(preload, `
    import fs from 'node:fs'; import cp from 'node:child_process'; import net from 'node:net'; import {syncBuiltinESMExports} from 'node:module';
    Object.defineProperty(process,'platform',{value:'darwin'});
    Object.defineProperty(process,'arch',{value:process.env.ADMISSION_FIXTURE_ARCH??'arm64'});
    globalThis.admissionPsCalls=0;
    cp.execFileSync=function(bin,args,...rest){
      // How the hook identifies the running Claude binary (#9416): c.binary is
      // that file, seen behind one shell as Claude runs a hook command.
      if(bin==='/bin/ps') return '4242\\n';
      if(bin==='/usr/sbin/lsof'){
        const running=JSON.parse(fs.readFileSync(process.env.ADMISSION_FIXTURE,'utf8')).binary;
        if(!running) throw Object.assign(new Error('fixture: no running binary'),{status:1});
        const file=args.includes('4242')?running:'/bin/sh',st=fs.statSync(file,{bigint:true});
        return 'p1\\nftxt\\nD0x'+st.dev.toString(16)+'\\ni'+st.ino+'\\nn'+file+'\\nftxt\\nD0x1\\ni1\\nn/fixture/other\\n';
      }
      if(bin!=='ps' && bin!=='lsof') throw Object.assign(new Error('fixture spawn denied'),{code:'EPERM'});
      const c=JSON.parse(fs.readFileSync(process.env.ADMISSION_FIXTURE,'utf8'));
      if(bin==='lsof') throw Object.assign(new Error('no marker'),{status:1});
      globalThis.admissionPsCalls++;
      if(c.consumer || c.failPs) throw Object.assign(new Error('ps denied'),{code:'EPERM'});
      const cols=args.at(-1); const start='Wed Oct 21 16:00:00 2026';
      if(cols==='pid=') return '1\\n'+process.ppid+'\\n';
      if(args[0]==='-p') {
        if(!c.old) throw Object.assign(new Error('gone'),{status:1});
        if(cols==='stat=,lstart=') return 'S '+start;
        if(cols==='args=') return 'node /fixture/scripts/codex-companion.mjs task-worker';
        if(cols==='comm=') return 'node';
      }
      const pids=[process.pid,...(c.old?[606060]:[])];
      if(cols==='pid=,ppid=,uid=,stat=,lstart=') return pids.map(p=>p+' '+process.ppid+' 501 S '+start).join('\\n');
      if(cols==='pid=,comm=') return pids.map(p=>p+' node').join('\\n');
      if(cols==='pid=,args=') return pids.map(p=>p+' node /fixture/scripts/codex-companion.mjs task-worker').join('\\n');
      throw new Error('unexpected ps fixture');
    };
    const rename=fs.renameSync;
    fs.renameSync=function(from,to,...rest){const r=rename.call(this,from,to,...rest);
      const c=JSON.parse(fs.readFileSync(process.env.ADMISSION_FIXTURE,'utf8'));
      if(String(to).endsWith('/fence.json') && c.crash) process.kill(process.pid,'SIGKILL');
      if(to===process.env.CLAUDE_ENV_FILE && c.crashExport && fs.readFileSync(to,'utf8').includes("export CODEX_COMPANION_LOCK_ADMISSION='{")) process.kill(process.pid,'SIGKILL');
      return r;};
    const append=fs.appendFileSync;
    fs.appendFileSync=function(file,data,...rest){const r=append.call(this,file,data,...rest);
      if(JSON.parse(fs.readFileSync(process.env.ADMISSION_FIXTURE,'utf8')).crashExport && String(data).startsWith("export CODEX_COMPANION_LOCK_ADMISSION='{\"))process.kill(process.pid,'SIGKILL');
      return r;};
    const stdout=process.stdout.write.bind(process.stdout);
    process.stdout.write=function(data,...rest){const r=stdout(data,...rest);
      if(JSON.parse(fs.readFileSync(process.env.ADMISSION_FIXTURE,'utf8')).crashStdout && String(data).includes('codexStateLockAdmission'))process.kill(process.pid,'SIGKILL');
      return r;};
    const read=fs.readFileSync;let receiptReads=0;
    fs.readFileSync=function(file,...rest){
      if(file===0&&process.env.ADMISSION_STDIN_HOLD)while(!fs.existsSync(process.env.ADMISSION_STDIN_HOLD))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
      const c=JSON.parse(read.call(this,process.env.ADMISSION_FIXTURE,'utf8'));
      // The product canonicalizes the transcript; TMPDIR can contain symlinks.
      if(c.denyAfterReceipt && typeof file==='string' && fs.existsSync(file) && fs.realpathSync(file)===fs.realpathSync(c.transcript) && ++receiptReads>1)throw Object.assign(new Error('receipt became unreadable'),{code:'EPERM'});
      return read.call(this,file,...rest);};
    const initial=JSON.parse(read(process.env.ADMISSION_FIXTURE,'utf8'));
    if(initial.brokerWitness)net.createConnection=function(){fs.appendFileSync(initial.brokerWitness,'attempted\\n');throw new Error('fixture broker connection blocked');};
    if(initial.fast){let tick=0;Object.defineProperty(performance,'now',{value:()=>tick+=10000});}
    syncBuiltinESMExports();
  `);
  // An own home: the proofs made on this machine must not leak in (#9416).
  const env = { ...process.env, NODE_OPTIONS: "", HOME: path.join(root, "home"), CLAUDE_ENV_FILE: envFile,
    CLAUDE_PLUGIN_DATA: path.join(root, "data"), CLAUDE_CONFIG_DIR:path.join(root,"claude"), ADMISSION_FIXTURE: config };
  delete env[CERT];
  env.CLAUDE_CODE_SESSION_ID = "session-current";
  delete env.CODEX_COMPANION_SESSION_ID;
  // Only the notice tests name a running binary; the outer session's own must not leak in.
  delete env.CLAUDE_CODE_EXECPATH;
  delete env.AI_AGENT;
  const hookInput = (extra = {}) => ({ cwd: workspace, session_id: "session-current", transcript_path: transcript, source: "startup", ...extra });
  const receipt = (result, extra = {}) => {
    const r = fill(RECORDS.hookSuccess, { sessionId: extra.sessionId ?? "session-current", cwd: workspace, source: extra.source ?? "startup", exitCode: result.status ?? 1, stdout: result.stdout });
    return { ...r, attachment: { ...r.attachment, ...extra.attachment }, ...extra.record };
  };
  const appendReceipt = (result, extra = {}) => fs.appendFileSync(extra.transcriptFile ?? transcript, JSON.stringify(receipt(result, extra))+"\n");
  const runHook = (spec = {}, input = JSON.stringify(hookInput()), receiptOptions = {}) => {
    fs.writeFileSync(config, JSON.stringify(spec));
    const result = spawnSync(process.execPath, ["--import", preload, hook, "SessionStart"], {
      cwd: workspace, env, encoding: "utf8", input
    });
    let source = "startup"; try {source=JSON.parse(input).source;} catch {}
    if (!receiptOptions.omit) appendReceipt(result, {source, ...receiptOptions});
    return result;
  };
  // The real hook, started now and fed its stdin later: it begins its attempt
  // before reading stdin, so the attempt stays pending until feed().
  let holds = 0;
  const clearToken = () => {
    const stat = fs.statSync(env.CLAUDE_ENV_FILE, { bigint: true });
    const count = fs.readFileSync(env.CLAUDE_ENV_FILE, "utf8").split("\n").filter((l) => l === `export ${CERT}=''`).length;
    return count > 0 ? `${stat.ino}:${count}` : null;
  };
  const startHook = async (input = hookInput(), spec = {}, extraEnv = {}) => {
    fs.writeFileSync(config, JSON.stringify(spec));
    const before = clearToken();
    // The input is on stdin at once, as from Claude; the preload holds the
    // hook's stdin read until the hold file exists.
    const holdFile = path.join(root, `stdin-hold-${++holds}`);
    const child = spawn(process.execPath, ["--import", preload, hook, "SessionStart"], { cwd: workspace, env: { ...env, ...extraEnv, ADMISSION_STDIN_HOLD: holdFile }, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.end(JSON.stringify(input));
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; }); child.stderr.on("data", (d) => { stderr += d; });
    const exited = new Promise((resolve) => child.once("close", (status, signal) => resolve({ status, signal, stdout, stderr })));
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
    // The hook clears the export only after its attempt is committed.
    for (let i = 0; i < 500 && (clearToken() ?? before) === before && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 10));
    const after = clearToken();
    assert.ok(after !== null && after !== before, "hook did not begin its attempt");
    return { feed: async (receiptOptions = {}) => { fs.writeFileSync(holdFile, ""); const result = await exited;
      if (!receiptOptions.omit) appendReceipt(result, { source: input.source, sessionId: input.session_id, ...receiptOptions }); return result; } };
  };
  // cwd: the workspace the write asks for (default the session's own).
  const consume = (extra = {}, write = false, cwd = workspace) => {
    fs.writeFileSync(config, JSON.stringify({ consumer: true }));
    const code = `Object.assign(process.env,${JSON.stringify(extra)}); const m=await import(${JSON.stringify(state)}); const cwd=process.argv[1];
      const lock=m.openStateLock(cwd); let acquired=false,error=null;
      try {if(${write === "denied"}) {let tick=0;Object.defineProperty(performance,'now',{value:()=>tick+=10000});m.updateState(cwd,s=>{s.config.stopReviewGate=true;});}
        const h=lock.tryAcquire(); acquired=!!h; if(h) lock.release(h);
        if(acquired && ${write === true}) m.updateState(cwd,s=>{s.config.stopReviewGate=true;});
        if(acquired && ${write === "seed-job"}) {const job={id:'fixture-queued',sessionId:'session-current',status:'queued',phase:'queued',pid:null};m.upsertJob(cwd,job);m.writeJobFile(cwd,job.id,job);}
      } catch(e){error={code:e.code,message:e.message,stackHasMessage:String(e.stack).includes(e.message)};}
      console.log(JSON.stringify({acquired,error,fence:m.resolveLockPath(cwd),psCalls:globalThis.admissionPsCalls}));`;
    const r = spawnSync("/bin/bash", ["-c", 'source "$1"; exec "$2" --import "$3" --input-type=module -e "$4" "$5"', "fixture", envFile, process.execPath, preload, code, cwd], {
      cwd, env: { ...env, ...extra }, encoding: "utf8"
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const activate = (event, extra = {}, input = hookInput(), fixedCaller = true) => {
    fs.writeFileSync(config, JSON.stringify({consumer:true}));
    const caller=event==="Stop"?path.join(repo,"plugins/codex/scripts/stop-review-gate-hook.mjs"):hook;
    const code = `const cwd=process.argv[1];${fixedCaller?`process.argv[1]=${JSON.stringify(caller)};process.argv[2]=${JSON.stringify(event==="SessionEnd"?"SessionEnd":undefined)};`:""}const m=await import(${JSON.stringify(state)});let acquired=false,error=null;
      try{m.activateFixedHookAdmission(${JSON.stringify(input)},${JSON.stringify(event)});const l=m.openStateLock(cwd);const h=l.tryAcquire();acquired=!!h;if(h)l.release(h);}catch(e){error=e.message;}
      console.log(JSON.stringify({acquired,error,psCalls:globalThis.admissionPsCalls}));`;
    const r=spawnSync(process.execPath,["--import",preload,"--input-type=module","-e",code,workspace],{cwd:workspace,env:{...env,...extra},encoding:"utf8"});
    assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);
  };
  const runFixed = (event, spec={}, cwd=workspace) => {
    fs.writeFileSync(config, JSON.stringify({consumer:true,transcript,...spec}));
    const entry = event === "Stop" ? path.join(repo, "plugins/codex/scripts/stop-review-gate-hook.mjs") : hook;
    return spawnSync(process.execPath,["--import",preload,entry,event],{cwd,env:{...env,...(spec.brokerWitness?{CODEX_COMPANION_APP_SERVER_ENDPOINT:`unix:${path.join(root,'broker.sock')}`}:{})},input:JSON.stringify(hookInput({hook_event_name:event,cwd})),encoding:"utf8"});
  };
  const complete = (mode) => {
    fs.writeFileSync(config,JSON.stringify({consumer:true}));
    const code=`process.argv[1]=${JSON.stringify(hook)};process.argv[2]='SessionEnd';const m=await import(${JSON.stringify(state)});let completed=false,error=null;
      try{const a=${mode==="forged"?`{...JSON.parse(process.env.${CERT}),attemptId:JSON.parse(JSON.parse((await import('node:fs')).readFileSync(${JSON.stringify(transcript)},'utf8').trim().split('\\n').at(-1)).attachment.stdout).codexStateLockAdmission.attemptId}`:`m.activateFixedHookAdmission(${JSON.stringify(hookInput())},'SessionEnd')`};
      ${mode==="wrong path"?`process.argv[1]=${JSON.stringify(workspace)};`:""}m.completeFixedSessionEndAdmission(a);completed=true;}catch(e){error=e.message;}console.log(JSON.stringify({completed,error}));`;
    const r=spawnSync("/bin/bash",["-c",'source "$1"; exec "$2" --import "$3" --input-type=module -e "$4"',"fixture",envFile,process.execPath,preload,code],{cwd:workspace,env,encoding:"utf8"});
    assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);
  };
  const pausedEnd = async () => {
    fs.writeFileSync(config,JSON.stringify({consumer:true}));
    const code=`process.argv[1]=${JSON.stringify(hook)};process.argv[2]='SessionEnd';const m=await import(${JSON.stringify(state)});
      const a=m.activateFixedHookAdmission(${JSON.stringify(hookInput())},'SessionEnd');console.log('activated');
      process.stdin.once('data',()=>{let completed=false,error=null;try{m.completeFixedSessionEndAdmission(a);completed=true;}catch(e){error=e.message;}console.log(JSON.stringify({completed,error}));process.stdin.destroy();});`;
    const child=spawn(process.execPath,["--import",preload,"--input-type=module","-e",code],{cwd:workspace,env,stdio:["pipe","pipe","pipe"]});
    const exited=new Promise(resolve=>child.once("close",resolve));
    t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill("SIGKILL");await exited;});
    let stderr="";child.stderr.on("data",d=>{stderr+=d;});
    const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
    const ready=await lines.next();assert.equal(ready.value,"activated",stderr);
    return {finish:async()=>{child.stdin.end("complete\n");const r=await lines.next();await exited;return JSON.parse(r.value);}};
  };
  // A Stop or SessionEnd activation held open: it activates now and tries
  // its state write only when told to.
  const pausedActivation = async (event) => {
    fs.writeFileSync(config,JSON.stringify({consumer:true}));
    const caller=event==="Stop"?path.join(repo,"plugins/codex/scripts/stop-review-gate-hook.mjs"):hook;
    const code=`process.argv[1]=${JSON.stringify(caller)};process.argv[2]=${JSON.stringify(event==="SessionEnd"?"SessionEnd":undefined)};const cwd=${JSON.stringify(workspace)};const m=await import(${JSON.stringify(state)});
      m.activateFixedHookAdmission(${JSON.stringify(hookInput())},${JSON.stringify(event)});console.log('activated');
      process.stdin.once('data',()=>{let acquired=false,error=null;try{const l=m.openStateLock(cwd);const h=l.tryAcquire();acquired=!!h;if(h)l.release(h);}catch(e){error=e.message;}console.log(JSON.stringify({acquired,error}));process.stdin.destroy();});`;
    const child=spawn(process.execPath,["--import",preload,"--input-type=module","-e",code],{cwd:workspace,env,stdio:["pipe","pipe","pipe"]});
    const exited=new Promise(resolve=>child.once("close",resolve));
    t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill("SIGKILL");await exited;});
    let stderr="";child.stderr.on("data",d=>{stderr+=d;});
    const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
    const ready=await lines.next();assert.equal(ready.value,"activated",stderr);
    return {write:async()=>{child.stdin.end("go\n");const r=await lines.next();await exited;return JSON.parse(r.value);}};
  };
  // A worker process started from Bash: it inherits the envelope exported at
  // that moment and publishes a job result through runTrackedJob.
  const startWorker = (job, { waitMs = null, holdFile } = {}) => {
    fs.writeFileSync(config, JSON.stringify({ consumer: true }));
    const tracked = pathToFileURL(path.join(repo, "plugins/codex/scripts/lib/tracked-jobs.mjs")).href;
    const code = `const t=await import(${JSON.stringify(tracked)});const fs=await import('node:fs');const job=JSON.parse(process.argv[1]);let published=false,error=null;
      try{await t.runTrackedJob(job,async()=>{while(!fs.existsSync(${JSON.stringify(holdFile)}))await new Promise(r=>setTimeout(r,20));return {exitStatus:0,threadId:'thread-1',turnId:'turn-1',payload:{ok:true},rendered:'worker result survives compact',summary:'done'};});published=true;}
      catch(e){error={code:e.code,message:e.message};}console.log(JSON.stringify({published,error}));`;
    const extra = waitMs === null ? {} : { CODEX_COMPANION_FINAL_PUBLISH_WAIT_MS: String(waitMs) };
    const child = spawn("/bin/bash", ["-c", 'source "$1"; exec "$2" --import "$3" --input-type=module -e "$4" "$5"', "worker", envFile, process.execPath, preload, code, JSON.stringify(job)], { cwd: workspace, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; }); child.stderr.on("data", (d) => { stderr += d; });
    const exited = new Promise((resolve) => child.once("close", (status) => resolve({ status, stdout, stderr })));
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
    return exited;
  };
  // Refusal class of one acquire attempt: definitive is ESTATELOCKREFUSED,
  // transient is ESTATELOCKTIMEOUT with refusal "transient".
  // sourced: the env file this Bash call sources (default the live one).
  const classify = (extra = {}, sourced = envFile) => {
    fs.writeFileSync(config, JSON.stringify({ consumer: true }));
    const code = `const m=await import(${JSON.stringify(state)});const l=m.openStateLock(process.argv[1]);let out;
      try{const h=l.acquire({deadlineMs:0});l.release(h);out='acquired';}catch(e){out=e.code==='ESTATELOCKREFUSED'?'definitive':e.code==='ESTATELOCKTIMEOUT'&&e.refusal==='transient'?'transient':String(e.code)+'/'+e.refusal;}console.log(out);`;
    const r = spawnSync("/bin/bash", ["-c", 'source "$1"; exec "$2" --import "$3" --input-type=module -e "$4" "$5"', "fixture", sourced, process.execPath, preload, code, workspace], { cwd: workspace, env: { ...env, ...extra }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const readEnvelope = () => { const line = fs.readFileSync(envFile, "utf8").trim().split("\n").filter((l) => l.startsWith(`export ${CERT}='{`)).at(-1); return line ? JSON.parse(line.slice(`export ${CERT}='`.length, -1)) : null; };
  return { root, workspace, envFile, transcript, runHook, startHook, consume, classify, activate, pausedActivation, startWorker, readEnvelope, complete, pausedEnd, runFixed, hookInput, receipt, appendReceipt, env, repo };
}

function prepared(t) {
  const f = fixture(t);
  const r = f.runHook();
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(f.envFile, "utf8"), /CODEX_COMPANION_LOCK_ADMISSION='\{/);
  const c = f.consume();
  assert.equal(c.acquired, true, JSON.stringify(c));
  assert.equal(c.psCalls, 0);
  return { ...f, fence: c.fence };
}

test("route2: hook seal is consumed without ps and permits a real state commit", options, (t) => {
  const f = prepared(t);
  const r = f.consume({}, true);
  assert.equal(r.acquired, true, JSON.stringify(r));
  assert.equal(r.psCalls, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(r.fence), "state.json"))).config.stopReviewGate, true);
});

test("route2: absent hook refuses without publishing F", options, (t) => {
  const f = fixture(t);
  const r = f.consume();
  assert.equal(r.acquired, false);
  assert.equal(fs.existsSync(r.fence), false);
  assert.equal(r.psCalls, 0);
});

test("route2: refused state write cannot create job directories before admission", options, (t) => {
  const f = fixture(t);
  const r = f.consume({}, "denied");
  assert.equal(r.error?.code, "ESTATELOCKREFUSED");
  assert.equal(fs.existsSync(path.dirname(r.fence)), false);
});

for (const fault of ["missing record", "unsealed record", "replaced F", "replaced A", "changed record", "different root", "different session", "malformed certificate"]) {
  test(`route2: ${fault} refuses without repairing evidence`, options, (t) => {
    const f = prepared(t);
    const record = path.join(f.fence, "fence.json");
    const extra = {};
    if (fault === "missing record") fs.unlinkSync(record);
    if (fault === "unsealed record") { const r = JSON.parse(fs.readFileSync(record)); r.sealedAt = null; fs.writeFileSync(record, JSON.stringify(r)); }
    if (fault === "changed record") fs.appendFileSync(record, "\n");
    if (fault === "replaced F") { fs.renameSync(f.fence, `${f.fence}.original`); fs.cpSync(`${f.fence}.original`, f.fence, { recursive: true }); }
    if (fault === "replaced A") { fs.renameSync(`${f.fence}.db`, `${f.fence}.db.original`); fs.copyFileSync(`${f.fence}.db.original`, `${f.fence}.db`); }
    if (fault === "different root") extra.CLAUDE_PLUGIN_DATA = path.join(f.root, "other-data");
    if (fault === "different session") fs.appendFileSync(f.envFile, "export CODEX_COMPANION_SESSION_ID='other-session'\n");
    if (fault === "malformed certificate") fs.appendFileSync(f.envFile, `export ${CERT}='invalid'\n`);
    const before = fs.existsSync(record) ? fs.readFileSync(record, "utf8") : null;
    const r = f.consume(extra);
    assert.equal(r.acquired, false, JSON.stringify(r));
    assert.equal(r.psCalls, 0);
    assert.equal(fs.existsSync(record) ? fs.readFileSync(record, "utf8") : null, before, "consumer cannot repair record");
    if (fault === "different root") assert.equal(fs.existsSync(r.fence), false);
  });
}

test("route2: hook error clears a prior certificate and refuses", options, (t) => {
  const f = prepared(t);
  const r = f.runHook({ failPs: true });
  assert.equal(r.status, 1, r.stderr);
  const c = f.consume();
  assert.equal(c.acquired, false, JSON.stringify(c));
  assert.equal(c.psCalls, 0);
});

test("route2: malformed hook input invalidates a previous export before parsing", options, (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.envFile, `export ${CERT}='prior-certificate'\n`);
  const r = f.runHook({}, "{invalid");
  assert.equal(r.status, 1);
  assert.equal(fs.readFileSync(f.envFile, "utf8").trim().split("\n").at(-1), `export ${CERT}=''`);
});

test("route2: hook crash after F publication exports no permission", options, (t) => {
  const f = fixture(t);
  const r = f.runHook({ crash: true });
  assert.equal(r.signal, "SIGKILL");
  const c = f.consume();
  assert.equal(c.acquired, false);
  assert.equal(c.psCalls, 0);
});

test("route2: live old S0 prevents hook seal; next hook after proven exit permits", options, (t) => {
  const f = fixture(t);
  const r = f.runHook({ old: true });
  assert.equal(r.status, 1, r.stderr);
  const c = f.consume();
  assert.equal(c.acquired, false);
  const record = JSON.parse(fs.readFileSync(path.join(c.fence, "fence.json")));
  assert.equal(record.sealedAt, null);
  assert.equal(record.S0.some(p => p.pid === 606060), true);
  assert.equal(f.runHook().status, 0);
  assert.equal(f.consume().acquired, true);
});

for (const event of ["Stop", "SessionEnd"]) {
  test(`transport: fixed ${event} consumes current certificate without Bash exports or scan`, options, (t) => {
    const f=prepared(t);
    const result=f.activate(event);
    assert.equal(result.acquired,true,JSON.stringify(result));
    assert.equal(result.psCalls,0);
  });
}

test("transport: real SessionEnd cancels the queued job and index using the current proof",options,t=>{
  const f=prepared(t);assert.equal(f.consume({},"seed-job").acquired,true);
  const result=f.runFixed("SessionEnd");assert.equal(result.status,0,result.stderr);
  const dir=path.dirname(f.fence);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,"state.json"))).jobs.find(j=>j.id==="fixture-queued").status,"cancelled");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,"jobs/fixture-queued.json"))).status,"cancelled");
});

test("transport: completed SessionEnd revokes the old Bash and fixed-hook certificate",options,t=>{
  const f=prepared(t);const r=f.runFixed("SessionEnd");assert.equal(r.status,0,r.stderr);
  assert.equal(f.consume().acquired,false);
  assert.equal(f.activate("Stop").acquired,false);
});

for(const mode of ["forged","wrong path"]){
  test(`transport: ${mode} End completion cannot revoke a current session`,options,t=>{
    const f=prepared(t);assert.equal(f.complete(mode).completed,false);
    assert.equal(f.consume().acquired,true);
  });
}

test("transport: an older End completion cannot revoke a newer successful SessionStart",options,async t=>{
  const f=prepared(t),oldEnd=await f.pausedEnd();
  assert.equal(f.runHook({},JSON.stringify(f.hookInput({source:"resume"}))).status,0);
  const result=await oldEnd.finish();assert.equal(result.completed,false,JSON.stringify(result));
  assert.equal(f.consume().acquired,true,"the newer capability must survive stale End completion");
});

test("transport: SessionEnd aborts teardown when proof becomes unreadable after activation",options,t=>{
  const f=prepared(t);assert.equal(f.consume({},"seed-job").acquired,true);
  const brokerWitness=path.join(f.root,"broker-attempts");
  const result=f.runFixed("SessionEnd",{denyAfterReceipt:true,fast:true,brokerWitness});
  assert.equal(result.status,1,"unknown proof must not be reported as successful teardown");
  assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(f.fence),"state.json"))).jobs[0].status,"queued");
  assert.equal(fs.existsSync(brokerWitness),false,"cancellation failure must abort before broker shutdown, even if later completion also refuses");
});

test("transport: provider may create transcript after SessionStart, only its later receipt grants access",options,t=>{
  const f=fixture(t);fs.unlinkSync(f.transcript);
  const r=f.runHook({},undefined,{omit:true});assert.equal(r.status,0,r.stderr);
  assert.equal(fs.existsSync(f.transcript),false,"hook must not create the provider transcript");
  assert.equal(f.consume().acquired,false);
  f.appendReceipt(r);assert.equal(f.consume().acquired,true);
});

test("transport: env-file failure already stops the old capability before parent receipt",options,t=>{
  const f=prepared(t);f.env.CLAUDE_ENV_FILE=f.root;
  const r=f.runHook({},undefined,{omit:true});assert.equal(r.status,1);
  assert.equal(f.consume().acquired,false,"old capability must be stopped even before the provider records this failure");
});

test("transport: an arbitrary hook cannot activate the certificate",options,t=>{
  const f=prepared(t);
  assert.equal(f.activate("PreToolUse").acquired,false);
});

test("transport: another configured SessionStart hook cannot shadow this hook's receipt",options,t=>{
  const f=prepared(t);
  f.appendReceipt({status:0,stdout:JSON.stringify({continue:true})},{attachment:{command:'node "/fixture/another-plugin/session-start.mjs"'}});
  assert.equal(f.consume().acquired,true);
  assert.equal(f.activate("SessionEnd").acquired,true);
});

for(const prior of ["success","failed","absent"]){
  test(`transport: official additional-context metadata after ${prior} is not a completion receipt`,options,t=>{
    const f=fixture(t),r=f.runHook({},undefined,{omit:true});assert.equal(r.status,0,r.stderr);
    if(prior!=="absent")f.appendReceipt(r,prior==="failed"?{attachment:{exitCode:1}}:{});
    const context={type:"attachment",version:"2.1.301",sessionId:"session-current",cwd:f.workspace,isSidechain:false,
      attachment:{type:"hook_additional_context",hookName:"SessionStart",hookEvent:"SessionStart",content:["Codex Companion session context refreshed."],toolUseID:"fixture-hook"}};
    fs.appendFileSync(f.transcript,JSON.stringify(context)+"\n");
    assert.equal(f.consume().acquired,prior==="success");
    assert.equal(f.activate("SessionEnd").acquired,prior==="success");
  });
}

// Claude Code merges the additionalContext of every SessionStart hook into one
// record, so with a second context hook (any real profile) content holds one
// string per hook; the literal 2.1.308 record is in its hashed fixture (#1916).
// It is still context, never a receipt: after a failed or absent receipt it
// grants nothing, and anything but a non-empty array of strings keeps refusing
// (a lone string: the test after this block).
const MERGED = JSON.parse(fs.readFileSync(new URL("./fixtures/provider-receipts/claude-code-2.1.308.json", import.meta.url), "utf8")).mergedContext;
const mergedRecord = (f, content = MERGED.attachment.content) => {
  const record = fill(MERGED, { uuid: "fixture-uuid", timestamp: new Date(0).toISOString(), rendered: "rendered context", cwd: f.workspace, sessionId: "session-current" });
  return { ...record, attachment: { ...record.attachment, content } };
};
for(const [label,content,prior,admitted] of [
  ["two strings, as 2.1.308 writes it",undefined,"success",true],
  ["two strings after a failed receipt",undefined,"failed",false],
  ["two strings and no receipt",undefined,"absent",false],
  ["a non-string member",["Codex Companion session context refreshed.",{text:"object"}],"success",false],
  ["an empty array",[],"success",false]
]){
  test(`transport: merged additional-context with ${label} ${admitted?"stays context":"grants nothing"}`,options,t=>{
    const f=fixture(t),r=f.runHook({},undefined,{omit:true});assert.equal(r.status,0,r.stderr);
    if(prior!=="absent")f.appendReceipt(r,{record:{version:"2.1.308"},...(prior==="failed"?{attachment:{exitCode:1}}:{})});
    fs.appendFileSync(f.transcript,JSON.stringify(mergedRecord(f,content))+"\n");
    assert.equal(f.consume().acquired,admitted);
    assert.equal(f.activate("SessionEnd").acquired,admitted);
  });
}

test("transport: unproven string additional-context shape cannot hide unknown receipt",options,t=>{
  const f=prepared(t);const r=f.receipt({status:0,stdout:""});
  r.attachment={type:"hook_additional_context",hookName:"SessionStart",hookEvent:"SessionStart",content:"unproven string shape",toolUseID:"fixture-hook"};
  fs.appendFileSync(f.transcript,JSON.stringify(r)+"\n");
  assert.equal(f.consume().acquired,false);
});

test("transport: a later SessionStart receipt with unknown command cannot be ignored",options,t=>{
  const f=prepared(t);f.appendReceipt({status:1,stdout:""},{attachment:{command:null}});
  assert.equal(f.consume().acquired,false);
  assert.equal(f.activate("Stop").acquired,false);
});

for(const fault of ["missing hook identity","wrong record type"]){
  test(`transport: own-command receipt with ${fault} cannot resurrect old success`,options,t=>{
    const f=prepared(t),r=JSON.parse(fs.readFileSync(f.transcript,"utf8").trim().split("\n").at(-1));
    if(fault==="missing hook identity"){delete r.attachment.hookName;delete r.attachment.hookEvent;}
    else r.type="unknown";
    fs.appendFileSync(f.transcript,JSON.stringify(r)+"\n");
    assert.equal(f.consume().acquired,false);
    assert.equal(f.activate("SessionEnd").acquired,false);
  });
}

for(const event of ["Stop","SessionEnd"]){
  test(`transport: ${event} event name alone cannot activate from another entrypoint`,options,t=>{
    const f=prepared(t);assert.equal(f.activate(event,{},f.hookInput(),false).acquired,false);
  });
}

// D (#1916): only a non-compact SessionStart replaces C; compact keeps it below.
for(const source of ["startup","resume","clear"]){
  test(`transport: ${source} SessionStart revokes the previous Bash capability`,options,t=>{
    const f=prepared(t),old=fs.readFileSync(f.envFile,"utf8");
    const result=f.runHook({},JSON.stringify(f.hookInput({source})));
    assert.equal(result.status,0,result.stderr);
    assert.equal(f.consume().acquired,true);
    fs.writeFileSync(f.envFile,old);
    assert.equal(f.consume().acquired,false,"old exported certificate must stay revoked");
    assert.equal(f.activate("Stop").acquired,true,"fixed hooks recover only the current capability");
  });
}

for(const fault of ["no receipt","nonzero success receipt","string zero","wrong version","wrong command","wrong session","wrong cwd","sidechain","wrong source","old token","other capability","partial receipt","malformed receipt","latest failure"]){
  test(`transport: ${fault} cannot authorize a sealed record`,options,t=>{
    const f=fixture(t),r=f.runHook({},undefined,{omit:true});
    assert.equal(r.status,0,r.stderr);
    const data=f.receipt(r);
    if(fault==="nonzero success receipt")data.attachment.exitCode=1;
    if(fault==="string zero")data.attachment.exitCode="0";
    if(fault==="wrong version")data.version="2.1.302";
    if(fault==="wrong command")data.attachment.command='node arbitrary-wrapper.mjs SessionStart';
    if(fault==="wrong session")data.sessionId="other-session";
    if(fault==="wrong cwd")data.cwd=f.root;
    if(fault==="sidechain")data.isSidechain=true;
    if(fault==="wrong source")data.attachment.hookName="SessionStart:resume";
    if(fault==="old token"){const value=JSON.parse(data.attachment.stdout||"{}");value.codexStateLockAdmission={...value.codexStateLockAdmission,attemptId:"0".repeat(64)};data.attachment.stdout=JSON.stringify(value);}
    if(fault==="other capability"){const value=JSON.parse(data.attachment.stdout||"{}");value.codexStateLockAdmission={...value.codexStateLockAdmission,capabilityId:"0".repeat(64)};data.attachment.stdout=JSON.stringify(value);}
    if(fault==="partial receipt")fs.writeFileSync(f.transcript,JSON.stringify(data).slice(0,-1));
    else if(fault==="malformed receipt")fs.writeFileSync(f.transcript,"{invalid}\n");
    else if(fault!=="no receipt")fs.writeFileSync(f.transcript,JSON.stringify(data)+"\n");
    if(fault==="latest failure")fs.appendFileSync(f.transcript,JSON.stringify({...data,attachment:{...data.attachment,type:"hook_non_blocking_error",exitCode:1,stdout:""}})+"\n");
    assert.equal(f.consume().acquired,false,"seal alone does not authorize Bash");
    assert.equal(f.activate("SessionEnd").acquired,false,"seal alone does not authorize fixed hooks");
  });
}

for(const fault of ["malformed input","scan failure","crash","crash after stdout"]){
  test(`transport: ${fault} revokes old Bash and fixed-hook proof`,options,t=>{
    const f=prepared(t),old=fs.readFileSync(f.envFile,"utf8");
    const r=f.runHook({failPs:fault==="scan failure",crashExport:fault==="crash",crashStdout:fault==="crash after stdout"},fault==="malformed input"?"{invalid":undefined);
    assert.ok(r.status!==0||r.signal);
    fs.writeFileSync(f.envFile,old);
    assert.equal(f.consume().acquired,false);
    assert.equal(f.activate("Stop").acquired,false);
  });
}

test("transport: changed root on a new SessionStart cannot preserve the old capability",options,t=>{
  const f=prepared(t),old=fs.readFileSync(f.envFile,"utf8");
  const other=path.join(f.root,"other-workspace");fs.mkdirSync(other);
  const r=f.runHook({},JSON.stringify(f.hookInput({cwd:other})));
  assert.equal(r.status,1,r.stderr);
  fs.writeFileSync(f.envFile,old);
  assert.equal(f.consume().acquired,false);
  assert.equal(f.activate("SessionEnd").acquired,false);
});

test("transport: changed plugin data root on SessionStart revokes rather than rebinds",options,t=>{
  const f=prepared(t),old=fs.readFileSync(f.envFile,"utf8"),original=f.env.CLAUDE_PLUGIN_DATA;
  f.env.CLAUDE_PLUGIN_DATA=path.join(f.root,"other-data");
  const r=f.runHook();assert.equal(r.status,1,r.stderr);
  f.env.CLAUDE_PLUGIN_DATA=original;fs.writeFileSync(f.envFile,old);
  assert.equal(f.consume().acquired,false);
  assert.equal(f.activate("Stop").acquired,false);
});

for(const fault of ["missing native SID","mismatched native SID","unknown source"]){
  test(`transport: ${fault} cannot grant new authority`,options,t=>{
    const f=fixture(t);
    if(fault==="missing native SID")delete f.env.CLAUDE_CODE_SESSION_ID;
    if(fault==="mismatched native SID")f.env.CLAUDE_CODE_SESSION_ID="other-native";
    const r=f.runHook({},fault==="unknown source"?JSON.stringify(f.hookInput({source:"unknown"})):undefined);
    assert.equal(r.status,1,r.stderr);assert.equal(f.consume().acquired,false);
  });
}

for(const fault of ["different SID","different root","different transcript"]){
  test(`transport: fixed hooks refuse ${fault}`,options,t=>{
    const f=prepared(t);
    const extra=fault==="different root"?{CLAUDE_PLUGIN_DATA:path.join(f.root,"another-data")}:{};
    const input=f.hookInput(fault==="different SID"?{session_id:"other-session"}:fault==="different transcript"?{transcript_path:path.join(f.root,"other.jsonl")} :{});
    assert.equal(f.activate("SessionEnd",extra,input).acquired,false);
  });
}

for(const fault of ["missing","replaced copy","corrupt","foreign root","changed epoch"]){
  test(`transport: ${fault} locator denies both consumers without repair`,options,t=>{
    const f=prepared(t);
    const file=path.join(f.env.CLAUDE_CONFIG_DIR,"codex-companion-session-admission",`${createHash("sha256").update("session-current").digest("hex")}.json`);
    if(!fs.existsSync(file)){assert.equal(f.consume().acquired,false,"missing locator must deny, including a pre-transport seal");return;}
    if(fault==="missing")fs.unlinkSync(file);
    else if(fault==="replaced copy"){fs.renameSync(file,`${file}.old`);fs.copyFileSync(`${file}.old`,file);}
    else if(fault==="corrupt")fs.writeFileSync(file,"{invalid");
    else {const value=JSON.parse(fs.readFileSync(file));if(fault==="foreign root")value.root=path.join(f.root,"other");else value.bindingEpoch="0".repeat(64);fs.writeFileSync(file,JSON.stringify(value));}
    const before=fs.existsSync(file)?fs.readFileSync(file,"utf8"):null;
    assert.equal(f.consume().acquired,false);
    assert.equal(f.activate("SessionEnd").acquired,false);
    assert.equal(fs.existsSync(file)?fs.readFileSync(file,"utf8"):null,before);
  });
}

// ---- D (#1916): capability C over compact, attempt T, receipt R ----
// Claude gives SessionStart the same input for a manual (/compact) and an
// automatic compact: source "compact". The harness separates them by what is
// in flight: manual between two Bash calls, automatic while a worker waits
// to publish. The native PTY proof covers the real triggers.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const envMap = (text) => Object.fromEntries(text.split("\n").filter((l) => l.startsWith("export ")).map((l) => { const m = /^export ([A-Z_]+)='(.*)'$/.exec(l); return [m[1], m[2].replace(/'"'"'/g, "'")]; }));
async function until(predicate, ms = 5000) { const end = Date.now() + ms; while (!predicate()) { if (Date.now() > end) throw new Error("condition not reached"); await sleep(20); } }

test("D: manual compact keeps C for the Bash envelope from before compact", options, (t) => {
  const f = prepared(t), old = fs.readFileSync(f.envFile, "utf8"), before = f.readEnvelope();
  const r = f.runHook({}, JSON.stringify(f.hookInput({ source: "compact" })));
  assert.equal(r.status, 0, r.stderr);
  const token = JSON.parse(r.stdout).codexStateLockAdmission;
  assert.deepEqual(Object.keys(token).sort(), ["attemptId", "capabilityId", "root", "sessionId", "source"]);
  assert.equal(token.capabilityId, before.capabilityId);
  assert.equal(token.source, "compact");
  assert.deepEqual(f.readEnvelope(), before, "compact exports the same C envelope");
  assert.equal(Object.hasOwn(before, "source"), false, "LOW-6: no source in the envelope");
  fs.writeFileSync(f.envFile, old);
  assert.equal(f.consume({}, true).acquired, true, "the envelope cached before compact still writes state");
  assert.equal(f.classify(), "acquired");
});

test("D: compact from a subfolder keeps admission for the start folder", options, (t) => {
  const f = prepared(t), before = f.readEnvelope();
  assert.equal(spawnSync("git", ["init", "-q", f.workspace]).status, 0);
  const cwd = path.join(f.workspace, "subfolder");
  fs.mkdirSync(cwd);
  const r = f.runHook({}, JSON.stringify(f.hookInput({ source: "compact", cwd })), { record: { cwd } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.readEnvelope(), before);
  // Try the write directly so a refusal reports the provider receipt error.
  const write = f.consume({}, "denied", cwd);
  assert.equal(write.acquired, true, write.error?.message);
  fs.appendFileSync(f.transcript, JSON.stringify({ ...mergedRecord(f), cwd }) + "\n");
  assert.equal(f.consume({}, true, cwd).acquired, true);
  // A later compact checks this receipt again as its predecessor.
  const next = f.runHook({}, JSON.stringify(f.hookInput({ source: "compact" })));
  assert.equal(next.status, 0, next.stderr);
});

for (const field of ["sessionId", "root"]) {
  test(`D: a compact receipt from a subfolder refuses a different token ${field}`, options, (t) => {
    const f = prepared(t);
    const cwd = path.join(f.workspace, "subfolder");
    fs.mkdirSync(cwd);
    const r = f.runHook({}, JSON.stringify(f.hookInput({ source: "compact", cwd })), { omit: true });
    assert.equal(r.status, 0, r.stderr);
    const output = JSON.parse(r.stdout);
    output.codexStateLockAdmission[field] += "-changed";
    f.appendReceipt({ ...r, stdout: JSON.stringify(output) }, { source: "compact", record: { cwd } });
    assert.equal(f.consume().acquired, false);
  });
}

test("D: a compact receipt still requires an absolute folder", options, (t) => {
  const f = prepared(t);
  const r = f.runHook({}, JSON.stringify(f.hookInput({ source: "compact" })), { record: { cwd: "relative" } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.consume().acquired, false);
});

test("D: moved context after startup cannot authorize a write", options, (t) => {
  const f = prepared(t);
  fs.appendFileSync(f.transcript, JSON.stringify({ ...mergedRecord(f), cwd: f.root }) + "\n");
  assert.equal(f.consume().acquired, false);
});

test("D: fixed hooks accept a subfolder of the same workspace and SessionEnd cleans up", options, (t) => {
  const f = prepared(t);
  assert.equal(spawnSync("git", ["init", "-q", f.workspace]).status, 0);
  const cwd = path.join(f.workspace, "subfolder");
  fs.mkdirSync(cwd);
  assert.equal(f.consume({}, "seed-job").acquired, true);
  assert.equal(f.activate("SessionEnd", {}, f.hookInput({ cwd: f.root })).acquired, false);
  const stop = f.activate("Stop", {}, f.hookInput({ cwd }));
  assert.equal(stop.acquired, true, stop.error);
  const end = f.runFixed("SessionEnd", {}, cwd);
  assert.equal(end.status, 0, end.stderr);
  const job = path.join(path.dirname(f.fence), "jobs/fixture-queued.json");
  assert.equal(JSON.parse(fs.readFileSync(job)).status, "cancelled");
  assert.equal(f.consume().acquired, false);
});

for (const field of ["session_id", "transcript_path"]) {
  test(`D: compact from a subfolder refuses a different ${field}`, options, (t) => {
    const f = prepared(t);
    const cwd = path.join(f.workspace, "subfolder");
    fs.mkdirSync(cwd);
    const changed = field === "session_id" ? "other-session" : path.join(f.root, "other.jsonl");
    const r = f.runHook({}, JSON.stringify(f.hookInput({ source: "compact", cwd, [field]: changed })));
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(f.consume().acquired, false);
  });
}

test("D: compact refuses while its attempt is pending, then admits after its own receipt", options, async (t) => {
  // A Bash call keeps the envelope it had before compact (Claude caches it).
  const f = prepared(t), held = path.join(f.root, "held.env");
  fs.writeFileSync(held, fs.readFileSync(f.envFile, "utf8"));
  const hook = await f.startHook(f.hookInput({ source: "compact" }));
  assert.equal(f.classify({}, held), "transient", "pending compact is a transient refusal");
  const r = await hook.feed({ omit: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.classify({}, held), "transient", "ready without this attempt's receipt is transient");
  f.appendReceipt(r, { source: "compact" });
  assert.equal(f.classify({}, held), "acquired");
});

for (const [name, setup] of [
  ["no earlier admission", (f) => { const r = f.runHook({}, JSON.stringify(f.hookInput({ source: "compact" }))); return r; }],
  ["a crashed earlier attempt", (f) => { const crash = f.runHook({ crashExport: true }); assert.equal(crash.signal, "SIGKILL"); return f.runHook({}, JSON.stringify(f.hookInput({ source: "compact" }))); }],
  ["a failed predecessor receipt", (f) => { f.appendReceipt({ status: 1, stdout: "" }); return f.runHook({}, JSON.stringify(f.hookInput({ source: "compact" }))); }],
  ["an unproven provider version", (f) => { const lines = fs.readFileSync(f.transcript, "utf8").trim().split("\n"); const last = JSON.parse(lines.pop()); last.version = "2.1.302"; fs.writeFileSync(f.transcript, [...lines, JSON.stringify(last)].join("\n") + "\n"); return f.runHook({}, JSON.stringify(f.hookInput({ source: "compact" }))); }]
]) {
  test(`D: compact after ${name} is refused and does not carry C forward`, options, (t) => {
    const f = name === "no earlier admission" ? fixture(t) : prepared(t), old = fs.readFileSync(f.envFile, "utf8");
    const r = setup(f);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    fs.writeFileSync(f.envFile, old);
    assert.equal(f.consume().acquired, false);
    assert.equal(f.activate("Stop").acquired, false);
    const resumed = f.runHook({}, JSON.stringify(f.hookInput({ source: "resume" })));
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(f.consume().acquired, true, "resume is the recovery route, with a new C");
    fs.writeFileSync(f.envFile, old);
    assert.equal(f.consume().acquired, false, "the old C stays revoked after the recovery resume");
    assert.equal(f.classify(), "definitive");
  });
}

for (const source of ["startup", "resume", "clear"]) {
  test(`D: ${source} after compact replaces the preserved C definitively`, options, (t) => {
    const f = prepared(t);
    assert.equal(f.runHook({}, JSON.stringify(f.hookInput({ source: "compact" }))).status, 0);
    const old = fs.readFileSync(f.envFile, "utf8"), oldC = f.readEnvelope().capabilityId;
    assert.equal(f.runHook({}, JSON.stringify(f.hookInput({ source }))).status, 0);
    assert.notEqual(f.readEnvelope().capabilityId, oldC);
    assert.equal(f.consume().acquired, true);
    fs.writeFileSync(f.envFile, old);
    assert.equal(f.classify(), "definitive");
  });
}

test("D: receipt of the current attempt that failed is definitive, an unattributed failure is transient", options, (t) => {
  const f = prepared(t);
  const r = f.runHook({}, JSON.stringify(f.hookInput({ source: "compact" })), { omit: true });
  assert.equal(r.status, 0, r.stderr);
  f.appendReceipt({ status: 1, stdout: "" }, { source: "compact" });
  assert.equal(f.classify(), "transient", "a failure without a token cannot be attributed to this attempt");
  f.appendReceipt({ status: 1, stdout: r.stdout }, { source: "compact" });
  assert.equal(f.classify(), "definitive", "a failure carrying this attempt's token ends it");
});

test("D: Stop activated before compact is bound to T1 and refuses after compact; a new activation works", options, async (t) => {
  const f = prepared(t);
  const stop = await f.pausedActivation("Stop");
  assert.equal(f.runHook({}, JSON.stringify(f.hookInput({ source: "compact" }))).status, 0);
  assert.equal((await stop.write()).acquired, false, "activation of T1 cannot write after T2");
  assert.equal(f.activate("Stop").acquired, true);
  assert.equal(f.consume().acquired, true, "Bash with C still works");
});

test("D: SessionEnd activated before compact cannot revoke after compact kept C", options, async (t) => {
  const f = prepared(t), end = await f.pausedEnd();
  assert.equal(f.runHook({}, JSON.stringify(f.hookInput({ source: "compact" }))).status, 0);
  const result = await end.finish();
  assert.equal(result.completed, false, JSON.stringify(result));
  assert.equal(f.consume().acquired, true);
});

test("D: Stop overlapping a pending compact refuses during and after it", options, async (t) => {
  const f = prepared(t), stop = await f.pausedActivation("Stop");
  const hook = await f.startHook(f.hookInput({ source: "compact" }));
  const during = await stop.write();
  assert.equal(during.acquired, false);
  assert.equal((await hook.feed()).status, 0);
  assert.equal(f.activate("Stop").acquired, true);
});

for (const second of ["resume", "compact"]) {
  test(`D: two hook processes on the same SID (compact, then ${second}): the earlier attempt cannot finish`, options, async (t) => {
    const f = prepared(t), old = fs.readFileSync(f.envFile, "utf8"), oldC = f.readEnvelope().capabilityId;
    const a = await f.startHook(f.hookInput({ source: "compact" }));
    const b = await f.startHook(f.hookInput({ source: second }));
    const ra = await a.feed();
    assert.equal(ra.status, 1, "T2 lost its CAS to T3");
    assert.match(ra.stderr, /no longer pending/);
    const rb = await b.feed();
    if (second === "resume") {
      assert.equal(rb.status, 0, rb.stderr);
      assert.notEqual(f.readEnvelope().capabilityId, oldC);
      assert.equal(f.consume().acquired, true);
    } else {
      assert.equal(rb.status, 1, "T3 saw T2 pending: no proven predecessor");
      assert.match(rb.stderr, /no proven ready predecessor/);
    }
    fs.writeFileSync(f.envFile, old);
    assert.equal(f.classify(), "definitive");
  });
}

test("D: arch mismatch refuses consumers and a compact; the same session on arm64 is unaffected", options, (t) => {
  const f = prepared(t);
  assert.equal(f.consume({ ADMISSION_FIXTURE_ARCH: "x64" }).acquired, false);
  assert.equal(f.classify({ ADMISSION_FIXTURE_ARCH: "x64" }), "definitive");
  assert.equal(f.activate("Stop", { ADMISSION_FIXTURE_ARCH: "x64" }).acquired, false);
  assert.equal(f.consume().acquired, true);
  const r = f.runHook({}, JSON.stringify(f.hookInput({ source: "compact" })), { omit: true });
  assert.equal(r.status, 0, "arm64 compact proves its arm64 predecessor");
});

test("D: compact under a mismatched arch cannot prove its predecessor", options, (t) => {
  const f = prepared(t), old = fs.readFileSync(f.envFile, "utf8");
  f.env.ADMISSION_FIXTURE_ARCH = "x64";
  const r = f.runHook({}, JSON.stringify(f.hookInput({ source: "compact" })));
  delete f.env.ADMISSION_FIXTURE_ARCH;
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /no longer pending|unproven|predecessor|refused/);
  fs.writeFileSync(f.envFile, old);
  assert.equal(f.consume().acquired, false);
});

for (const variant of ["missing", "corrupt", "duplicate", "range", "other adapter", "other platform"]) {
  test(`D: provider manifest ${variant} refuses every receipt`, options, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "manifest-variant-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.cpSync(path.join(defaultRepo, "plugins"), path.join(root, "plugins"), { recursive: true });
    const file = path.join(root, "plugins/codex/scripts/lib/provider-receipts.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (variant === "missing") fs.unlinkSync(file);
    else if (variant === "corrupt") fs.writeFileSync(file, "{");
    else {
      if (variant === "duplicate") data.entries.push({ ...data.entries[0], binarySha256: "0".repeat(64) });
      if (variant === "range") data.entries[0].version = "2.1.x";
      if (variant === "other adapter") data.entries[0].receiptAdapter = "something-else";
      if (variant === "other platform") data.entries[0].platform = "linux";
      fs.writeFileSync(file, JSON.stringify(data));
    }
    const f = fixture(t, root);
    assert.equal(f.runHook().status, 0, "SessionStart itself needs no receipt");
    assert.equal(f.consume().acquired, false);
    assert.equal(f.activate("Stop").acquired, false);
  });
}

test("D: the manifest names fixtures and evidence whose hashes match", options, () => {
  const data = JSON.parse(fs.readFileSync(path.join(defaultRepo, "plugins/codex/scripts/lib/provider-receipts.json"), "utf8"));
  for (const e of data.entries) {
    assert.equal(createHash("sha256").update(fs.readFileSync(path.join(defaultRepo, e.fixtures))).digest("hex"), e.fixturesSha256);
    assert.equal(createHash("sha256").update(fs.readFileSync(path.join(defaultRepo, e.evidenceSummary))).digest("hex"), e.evidenceSummarySha256);
  }
});

// Every admitted version has positive fixtures and a negative mismatch proof:
// its own measured record shapes admit (with the context record after the
// success record, as 2.1.308 writes it); the same records under an unlisted
// version refuse.
for (const e of JSON.parse(fs.readFileSync(path.join(defaultRepo, "plugins/codex/scripts/lib/provider-receipts.json"), "utf8")).entries) {
  test(`D: ${e.provider} ${e.version} ${e.platform}/${e.arch} fixtures admit, an unlisted version refuses`, options, (t) => {
    const shapes = JSON.parse(fs.readFileSync(path.join(defaultRepo, e.fixtures), "utf8"));
    for (const version of [e.version, "0.0.1"]) {
      const f = fixture(t), r = f.runHook({}, undefined, { omit: true });
      assert.equal(r.status, 0, r.stderr);
      const values = { sessionId: "session-current", cwd: f.workspace, source: "startup", exitCode: r.status, stdout: r.stdout, content: "context", toolUseID: "fixture-hook" };
      const context = shapes.mergedContext ? { ...fill(shapes.mergedContext, { ...values, uuid: "fixture-uuid", timestamp: new Date(0).toISOString(), rendered: "rendered" }) } : fill(shapes.additionalContext, values);
      const records = [fill(shapes.hookSuccess, values), context].map((record) => ({ ...record, version }));
      fs.writeFileSync(f.transcript, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
      const admitted = version === e.version;
      assert.equal(f.consume().acquired, admitted, `Bash under ${version}`);
      assert.equal(f.activate("Stop").acquired, admitted, `Stop under ${version}`);
    }
  });
}

// An unproven running version is visible at SessionStart (user and agent),
// once per new capability (not on compact); the notice grants nothing, and the
// proven route keeps its exact output. Only the running binary's own path
// counts: a launcher symlink is not followed, since its target can already be
// a newer binary than the one running. A version proven elsewhere is named so.
const versionLink = (t, version) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "execpath-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "versions"));
  fs.writeFileSync(path.join(dir, "versions", version), "");
  fs.symlinkSync(path.join(dir, "versions", version), path.join(dir, "claude"));
  return path.join(dir, "claude");
};
for (const [label, execPath, source, warned, extraEnv = {}] of [
  ["unproven native version", () => "/opt/claude/versions/0.0.1", "startup", /Claude Code 0\.0\.1 .*no valid receipt proof, so .*'admission refused'.*source repository.*--expect-version 0\.0\.1 --local-receipt/s],
  ["a version proven only on another arch", () => "/opt/claude/versions/2.1.308", "startup", /Claude Code 2\.1\.308 on darwin\/x64 .*\(it is proven only on darwin\/arm64\), so /s, { ADMISSION_FIXTURE_ARCH: "x64" }],
  ["a launcher symlink to an unproven version", (t) => versionLink(t, "0.0.1"), "startup", null],
  ["unproven native version on compact", () => "/opt/claude/versions/0.0.1", "compact", null],
  ["proven native version", () => "/opt/claude/versions/2.1.308", "startup", null],
  ["non-native executable", () => "/usr/local/bin/node", "startup", null],
  // #5266: in stream-json mode Claude Code (2.1.308 and 2.1.321 measured, via
  // the launcher and direct) gives a hook no CLAUDE_CODE_EXECPATH; AI_AGENT
  // names the version the running process itself reports.
  ["an unproven version named only by AI_AGENT", () => null, "startup", /Claude Code 0\.0\.1 on darwin\/arm64 .*--expect-version 0\.0\.1 --local-receipt/s, { AI_AGENT: "claude-code_0-0-1_harness" }],
  ["an unproven AI_AGENT version behind a launcher symlink", (t) => versionLink(t, "2.1.308"), "startup", /Claude Code 0\.0\.1 /, { AI_AGENT: "claude-code_0-0-1_harness" }],
  ["a proven version named only by AI_AGENT", () => null, "startup", null, { AI_AGENT: "claude-code_2-1-308_harness" }],
  ["an AI_AGENT of another agent", () => null, "startup", null, { AI_AGENT: "codex_0-0-1" }],
  ["an unproven AI_AGENT version on compact", () => null, "compact", null, { AI_AGENT: "claude-code_0-0-1_harness" }]
]) {
  test(`D: SessionStart with ${label} ${warned ? "warns" : "stays silent"}`, options, (t) => {
    const f = source === "compact" ? prepared(t) : fixture(t);
    const exec = execPath(t);
    Object.assign(f.env, extraEnv);
    if (exec === null) delete f.env.CLAUDE_CODE_EXECPATH; else f.env.CLAUDE_CODE_EXECPATH = exec;
    const r = f.runHook({}, JSON.stringify(f.hookInput({ source })), { omit: true });
    if (source === "compact") {
      // The predecessor's receipt is proven, so the compact succeeds; it keeps
      // C and does not repeat the notice.
      assert.equal(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout);
      assert.equal(Object.hasOwn(out, "systemMessage"), false);
      assert.match(out.hookSpecificOutput.additionalContext, /^Codex Companion session context refreshed at [^\n]+\.$/);
      return;
    }
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(Object.hasOwn(out, "systemMessage"), Boolean(warned));
    const context = out.hookSpecificOutput.additionalContext;
    if (warned) {
      assert.match(out.systemMessage, warned);
      assert.equal(context.split("\n")[1], out.systemMessage);
      // The notice is no admission: the receipt of this version still refuses.
      f.appendReceipt(r, { record: { version: /Claude Code (\d+\.\d+\.\d+) /.exec(out.systemMessage)[1] } });
      assert.equal(f.consume().acquired, false);
    } else {
      assert.match(context, /^Codex Companion session context refreshed at [^\n]+\.$/);
      f.appendReceipt(r);
      assert.equal(f.consume().acquired, true);
    }
  });
}

// Why the notice may only appear where admission refuses anyway: Claude
// records a systemMessage as its own hook_system_message record after the
// receipt (shape measured on 2.1.308), and that later record refuses at once.
test("D: a hook_system_message after a proven receipt refuses at once, not as pending", options, (t) => {
  const f = fixture(t);
  const r = f.runHook({}, undefined, { omit: true });
  assert.equal(r.status, 0, r.stderr);
  f.appendReceipt(r);
  assert.equal(f.classify(), "acquired");
  const proven = f.receipt(r);
  fs.appendFileSync(f.transcript, JSON.stringify({ ...proven, uuid: randomUUID(), attachment: {
    type: "hook_system_message", content: "Codex Companion: notice", hookName: "SessionStart:startup",
    toolUseID: randomUUID(), hookEvent: "SessionStart" } }) + "\n");
  assert.equal(f.classify(), "definitive");
});

// #5266: what a refused consumer is told. Only the reason changes: every case
// refused before in the same class and still does, and the same transcript
// under a proven version still admits. The first shape is the one 2.1.321
// wrote live: the fixed hook's success, then the merged context record.
const lastRecordsAs = (f, version, receipt) => {
  f.appendReceipt(receipt, { record: { version } });
  fs.appendFileSync(f.transcript, JSON.stringify({ ...mergedRecord(f), version }) + "\n");
};
const UNPROVEN = /provider version unproven \(claude-code 0\.0\.1 on darwin\/arm64\)/;
for (const [label, setup, outcome, reason] of [
  ["receipt and merged context of an unproven version", (f, r) => lastRecordsAs(f, "0.0.1", r), "definitive", UNPROVEN],
  ["the same records of a proven version", (f, r) => lastRecordsAs(f, "2.1.308", r), "acquired"],
  ["a proven receipt, then context of an unproven version", (f, r) => { f.appendReceipt(r, { record: { version: "2.1.308" } }); fs.appendFileSync(f.transcript, JSON.stringify({ ...mergedRecord(f), version: "0.0.1" }) + "\n"); }, "definitive", UNPROVEN],
  ["only merged context of an unproven version", (f) => fs.appendFileSync(f.transcript, JSON.stringify({ ...mergedRecord(f), version: "0.0.1" }) + "\n"), "definitive", UNPROVEN],
  // Unchanged: a failure without a token may be an earlier attempt's, so a
  // consumer may still wait for this attempt's own receipt.
  ["an unattributed failed receipt of an unproven version", (f) => f.appendReceipt({ status: 1, stdout: "" }, { record: { version: "0.0.1" } }), "transient", /session attempt receipt not recorded yet/]
]) {
  test(`#5266: ${label} ${outcome === "acquired" ? "admits" : `refuses (${outcome})`}`, options, (t) => {
    const f = fixture(t);
    const r = f.runHook({}, undefined, { omit: true });
    assert.equal(r.status, 0, r.stderr);
    setup(f, r);
    assert.equal(f.consume().acquired, outcome === "acquired");
    assert.equal(f.activate("SessionEnd").acquired, outcome === "acquired");
    assert.equal(f.classify(), outcome);
    if (outcome === "acquired") return;
    const w = f.consume({}, "denied");
    assert.equal(w.error?.code, outcome === "definitive" ? "ESTATELOCKREFUSED" : "ESTATELOCKTIMEOUT", JSON.stringify(w));
    assert.match(w.error.message, reason);
  });
}

// #5266: a write for another workspace refuses as before (#1916 binds a session
// to the root it started with), but says so instead of only "certificate
// missing"; the session's own workspace is unaffected.
// #9416: a version that is not in the released list, admitted by a green proof
// made on this machine. LOCAL is no released version.
const LOCAL = "2.9.9";
const manifestOf = (repo) => JSON.parse(fs.readFileSync(path.join(repo, "plugins/codex/scripts/lib/provider-receipts.json"), "utf8"));
const proofsDir = (f) => path.join(f.env.HOME, ".codex-companion/provider-receipts");
function localProof(f, change = {}, { file = (name) => name } = {}) {
  const binary = path.join(f.root, "claude-binary");
  fs.writeFileSync(binary, "the proven binary");
  const bytes = JSON.stringify({ schema: "codex-companion-local-receipt-v1", provider: "claude-code", version: LOCAL, platform: "darwin", arch: "arm64",
    receiptAdapter: "session-start-hook-success-v1", binarySha256: createHash("sha256").update("the proven binary").digest("hex"),
    admissionCodeSha256: admissionCodeSha256(), proofScriptSha256: manifestOf(defaultRepo).proofScript.sha256, passed: true, checks: { startup: true, faults: true }, ...change });
  fs.mkdirSync(proofsDir(f), { recursive: true });
  const target = path.join(proofsDir(f), file(`claude-code-${LOCAL}-darwin-arm64-${createHash("sha256").update(bytes).digest("hex")}.json`));
  fs.writeFileSync(target, bytes, { mode: 0o600 });
  return { binary, target };
}
// One session of LOCAL: the hook under the given binary, then Claude's records.
function localSession(f, spec, source = "startup") {
  const r = f.runHook(spec, JSON.stringify(f.hookInput({ source })), { omit: true });
  assert.equal(r.status, 0, r.stderr);
  f.appendReceipt(r, { source, record: { version: LOCAL } });
  fs.appendFileSync(f.transcript, JSON.stringify({ ...mergedRecord(f), version: LOCAL }) + "\n");
  return JSON.parse(r.stdout);
}
const copiedRepo = (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-proof-repo-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.join(defaultRepo, "plugins"), path.join(root, "plugins"), { recursive: true });
  return root;
};

test("#9416: a green local proof admits its version, also over compact and resume", options, (t) => {
  const f = fixture(t), { binary, target } = localProof(f);
  f.env.AI_AGENT = "claude-code_2-9-9_harness";
  const out = localSession(f, { binary });
  assert.equal(Object.hasOwn(out, "systemMessage"), false, "a proven binary gives no notice");
  assert.equal(f.consume({}, true).acquired, true);
  assert.equal(f.consume().psCalls, 0);
  assert.equal(f.activate("Stop").acquired, true);
  localSession(f, { binary }, "compact");
  assert.equal(f.consume().acquired, true);
  localSession(f, { binary }, "resume");
  assert.equal(f.consume().acquired, true);
  fs.unlinkSync(target);
  assert.equal(f.classify(), "definitive", "the proof is read again by every process");
});

const relabel = (target) => fs.writeFileSync(target, fs.readFileSync(target, "utf8").replace('"startup":true', '"startup":true '));
for (const [label, setup, reason] of [
  ["no local proof", () => ({}), /provider version unproven .*no proof in this plugin's provider-receipts\.json or on this machine/],
  ["a red proof", (f) => localProof(f, { passed: false }), /provider version unproven .*not green/],
  ["a proof with one red check", (f) => localProof(f, { checks: { startup: true, faults: false } }), /provider version unproven .*not green/],
  ["the candidate a red proof run left behind", (f) => localProof(f, { schema: "codex-companion-local-receipt-candidate-v1", passed: false, checks: undefined }), /provider version unproven .*candidate of a proof run, not a finished proof/],
  ["a candidate that claims to be green", (f) => localProof(f, { schema: "codex-companion-local-receipt-candidate-v1" }), /provider version unproven .*candidate of a proof run, not a finished proof/],
  ["a proof without checks", (f) => localProof(f, { checks: {} }), /provider version unproven .*not green/],
  ["another admission code", (f) => localProof(f, { admissionCodeSha256: "0".repeat(64) }), /provider version unproven .*lapsed: the plugin's admission code changed/],
  ["another proof script", (f) => localProof(f, { proofScriptSha256: "0".repeat(64) }), /provider version unproven .*lapsed: the released proof script/],
  ["a file edited by hand", (f) => { const p = localProof(f); relabel(p.target); return p; }, /provider version unproven .*not what the proof run wrote/],
  ["a file cut short", (f) => { const p = localProof(f); fs.truncateSync(p.target, 40); return p; }, /provider version unproven .*not what the proof run wrote/],
  ["a proof renamed to this version", (f) => localProof(f, { version: "2.9.8" }), /provider version unproven .*malformed/],
  ["a proof for another platform", (f) => localProof(f, { platform: "linux" }), /provider version unproven .*malformed/],
  ["a file others can write", (f) => { const p = localProof(f); fs.chmodSync(p.target, 0o666); return p; }, /provider version unproven .*another user can write it/],
  ["a symlink", (f) => { const p = localProof(f); fs.renameSync(p.target, path.join(f.root, "elsewhere")); fs.symlinkSync(path.join(f.root, "elsewhere"), p.target); return p; }, /provider version unproven .*refused: /],
  ["another file name", (f) => localProof(f, {}, { file: (name) => `copy-${name}` }), /provider version unproven .*no proof in/],
  ["another binary of the version", (f) => { const p = localProof(f); const other = path.join(f.root, "other"); fs.writeFileSync(other, "another binary"); return { binary: other }; }, /provider binary unproven .*for another binary/],
  ["a binary the hook could not identify", (f) => { localProof(f); return {}; }, /provider binary unproven .*could not be identified/]
]) {
  test(`#9416: ${label} admits nothing and says why`, options, (t) => {
    const f = fixture(t), { binary } = setup(f);
    f.env.AI_AGENT = "claude-code_2-9-9_harness";
    const out = localSession(f, binary ? { binary } : {});
    assert.match(out.systemMessage, /Claude Code 2\.9\.9 .*--expect-version 2\.9\.9 --local-receipt/s);
    assert.equal(f.consume().acquired, false);
    assert.equal(f.activate("Stop").acquired, false);
    assert.equal(f.classify(), "definitive");
    assert.match(f.consume({}, "denied").error.message, reason);
  });
}

test("#9416: a real change of the admission code lapses the proof", options, (t) => {
  const root = copiedRepo(t);
  const same = fixture(t, root), { binary } = localProof(same);
  localSession(same, { binary });
  assert.equal(same.consume().acquired, true, "the unchanged copy admits");
  fs.appendFileSync(path.join(root, "plugins/codex/scripts/lib/state.mjs"), "\n// changed\n");
  assert.equal(same.classify(), "definitive");
  assert.match(same.consume({}, "denied").error.message, /lapsed: the plugin's admission code changed/);
});

test("#9416: the plugin copy of a proof run admits its candidate, and only a candidate", options, (t) => {
  const root = copiedRepo(t), manifest = path.join(root, "plugins/codex/scripts/lib/provider-receipts.json");
  for (const [change, admitted] of [[{ schema: "codex-companion-local-receipt-candidate-v1", passed: false, checks: undefined }, true], [{}, false]]) {
    const f = fixture(t, root), { binary } = localProof(f, change);
    fs.writeFileSync(manifest, JSON.stringify({ ...manifestOf(defaultRepo), localReceiptsDir: proofsDir(f) }));
    localSession(f, { binary });
    assert.equal(f.consume().acquired, admitted);
  }
});

test("#9416: resuming a session under another binary of the proven version refuses", options, (t) => {
  const f = fixture(t), { binary } = localProof(f), other = path.join(f.root, "other");
  fs.writeFileSync(other, "another binary");
  localSession(f, { binary });
  assert.equal(f.consume().acquired, true);
  localSession(f, { binary: other }, "resume");
  assert.equal(f.classify(), "definitive");
});

test("#9416: a compact that can no longer identify the binary says so instead of refusing in silence", options, (t) => {
  const f = fixture(t), { binary } = localProof(f);
  f.env.AI_AGENT = "claude-code_2-9-9_harness";
  assert.equal(Object.hasOwn(localSession(f, { binary }), "systemMessage"), false);
  const out = localSession(f, {}, "compact");
  assert.match(out.systemMessage, /Claude Code 2\.9\.9 .*could not be identified/s);
  assert.equal(f.classify(), "definitive");
});

test("#9416: a released version is not measured, also with a local proof of another version", options, (t) => {
  const f = fixture(t), { binary } = localProof(f), released = path.join(f.root, "2.1.354");
  fs.copyFileSync(binary, released);
  const r = f.runHook({ binary: released });
  assert.equal(Object.hasOwn(JSON.parse(r.stdout).codexStateLockAdmission, "binarySha256"), false);
  assert.equal(f.consume().acquired, true);
});

test("#9416: a session started from another Claude session is admitted by its own binary, not by the inherited version", options, (t) => {
  const f = fixture(t), { binary } = localProof(f);
  Object.assign(f.env, { CLAUDE_CODE_EXECPATH: "/opt/claude/versions/2.1.354", AI_AGENT: "claude-code_2-1-354_harness" });
  localSession(f, { binary });
  assert.equal(f.consume().acquired, true);
});

test("#9416: a broken local list leaves released versions alone, a broken manifest refuses local proofs too", options, (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(proofsDir(f)), { recursive: true });
  fs.writeFileSync(proofsDir(f), "a file, not a folder");
  assert.equal(f.runHook().status, 0);
  assert.equal(f.consume().acquired, true, "released version");
  const root = copiedRepo(t);
  const g = fixture(t, root), { binary } = localProof(g);
  localSession(g, { binary });
  assert.equal(g.consume().acquired, true);
  fs.writeFileSync(path.join(root, "plugins/codex/scripts/lib/provider-receipts.json"), "{");
  assert.equal(g.classify(), "definitive");
});

test("#5266: a write for another workspace names the session's own root and still refuses", options, (t) => {
  const f = prepared(t);
  const other = path.join(f.root, "other-workspace");
  fs.mkdirSync(other);
  assert.equal(f.consume({}, false, other).acquired, false);
  const w = f.consume({}, "denied", other);
  assert.ok(w.error, JSON.stringify(w));
  // Exact paths: the state directory's own name also contains "other-workspace".
  assert.ok(w.error.message.includes(`started in (${fs.realpathSync(f.workspace)});`), w.error.message);
  assert.ok(w.error.message.endsWith(`: for ${other}, start a Claude session in ${other}`), w.error.message);
  assert.equal(w.error.stackHasMessage, true, "a logged stack shows the hint too");
  assert.equal(f.consume().acquired, true, "the session's own workspace still admits");
});

test("#5266: a write without the SessionStart envelope says the hook's admission is missing", options, (t) => {
  const f = prepared(t);
  fs.appendFileSync(f.envFile, `export ${CERT}=''\n`);
  const w = f.consume({}, "denied");
  assert.ok(w.error, JSON.stringify(w));
  assert.match(w.error.message, /no Codex state admission from this Claude session's SessionStart hook/);
});

// #5266 r2: on the Mac the hook scans processes twice and runs lsof per plugin
// process it finds; in a burst of starts the other starting hooks are such
// processes. Measured 16-11 on 2.1.321: 8 hooks at once took 5.3-5.6 s each,
// and Claude cancelled 7 live startups at the 5 s of the upstream default.
// The timeout must leave room for that; a cancelled hook grants nothing.
test("#5266 r2: the SessionStart hook timeout leaves room for a burst of starts", options, () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(defaultRepo, "plugins/codex/hooks/hooks.json"), "utf8")).hooks;
  const start = hooks.SessionStart.flatMap((group) => group.hooks).find((h) => h.command.includes("session-lifecycle-hook.mjs"));
  assert.ok(start.timeout >= 30, `SessionStart timeout ${start.timeout} s`);
});

// #5266 r2: with the envelope cleared, the refusal names what Claude recorded
// for the hook (live shapes of 2.1.321), so the agent sees a timeout or the
// hook's own reason instead of a guess. Text only: it still refuses.
const startRecord = (f, attachment) => JSON.stringify({ type: "attachment", version: "2.1.321", sessionId: "session-current", isSidechain: false,
  timestamp: "2026-11-15T23:06:23.031Z", cwd: f.workspace, attachment: { hookName: "SessionStart:startup", toolUseID: "fixture-hook", hookEvent: "SessionStart",
    command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/session-lifecycle-hook.mjs" SessionStart', ...attachment } }) + "\n";
const RECORD_AT = "Claude's last record of the hook (2026-11-15T23:06:23.031Z, SessionStart:startup)";
const SEAL_STDERR = "Failed with non-blocking status code: SessionStart could not seal the state lock: fence not sealed yet; to stop them: state-lock stop-old; state writes refused";
for (const [label, setup, expected] of [
  ["cancelled at its timeout", (f) => fs.appendFileSync(f.transcript, startRecord(f, { type: "hook_cancelled", durationMs: 5281, timedOut: true, timeoutMs: 5000 })),
    `is empty: ${RECORD_AT}: cancelled at its 5000 ms timeout after 5281 ms)`],
  ["that failed", (f) => fs.appendFileSync(f.transcript, startRecord(f, { type: "hook_non_blocking_error", exitCode: 1, durationMs: 1441, stdout: "", stderr: SEAL_STDERR })),
    `is empty: ${RECORD_AT}: hook_non_blocking_error (exit 1) after 1441 ms: ${SEAL_STDERR})`],
  // A failure first, then a later success: the latest record speaks.
  ["that succeeded last", (f) => { fs.appendFileSync(f.transcript, startRecord(f, { type: "hook_non_blocking_error", exitCode: 1, stderr: SEAL_STDERR }));
    fs.appendFileSync(f.transcript, startRecord(f, { type: "hook_success", exitCode: 0, stdout: "{}", stderr: "" })); },
    `is empty: ${RECORD_AT} says it succeeded, but this shell holds no admission now (a later run may have cleared it without a record))`],
  // Unreadable evidence never costs the message: the r1 text stays.
  ["without a transcript", (f) => fs.rmSync(f.transcript), "is empty: the hook did not complete)"],
  ["whose transcript is not a file", (f) => { fs.rmSync(f.transcript); fs.mkdirSync(f.transcript); }, "is empty: the hook did not complete)"]
]) {
  test(`#5266 r2: a write after a SessionStart hook ${label} names what Claude recorded`, options, (t) => {
    const f = fixture(t);
    const r = f.runHook({}, undefined, { omit: true });
    assert.equal(r.status, 0, r.stderr);
    // What a cancelled or failed hook leaves: the cleared envelope, then Claude's record.
    fs.appendFileSync(f.envFile, `export ${CERT}=''\n`);
    setup(f);
    assert.equal(f.consume().acquired, false);
    const w = f.consume({}, "denied");
    assert.ok(w.error, JSON.stringify(w));
    assert.ok(w.error.message.includes(expected), w.error.message);
    assert.match(w.error.message, /resuming or restarting this Claude session runs the hook again/);
  });
}

test("D: SessionStart with a malformed provider manifest names the manifest, not the version", options, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "manifest-notice-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.join(defaultRepo, "plugins"), path.join(root, "plugins"), { recursive: true });
  fs.writeFileSync(path.join(root, "plugins/codex/scripts/lib/provider-receipts.json"), "{");
  const f = fixture(t, root);
  f.env.CLAUDE_CODE_EXECPATH = "/opt/claude/versions/2.1.308";
  const r = f.runHook({}, undefined, { omit: true });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.systemMessage, /provider-receipts\.json is missing or malformed/);
  assert.equal(out.systemMessage.includes("2.1.308"), false);
});

// The queued job the consume helper seeds, as a worker would receive it.
function seedJob(f) {
  const seeded = f.consume({}, "seed-job");
  assert.equal(seeded.acquired, true);
  const jobs = path.join(path.dirname(seeded.fence), "jobs");
  return { id: "fixture-queued", sessionId: "session-current", status: "queued", phase: "queued", pid: null, jobClass: "task", title: "fixture worker",
    workspaceRoot: f.workspace, logFile: path.join(jobs, "fixture-queued.log"), file: path.join(jobs, "fixture-queued.json"), stateFile: path.join(path.dirname(jobs), "state.json") };
}

async function workerOverCompact(t, { waitMs, longPendingMs, finishWith = "compact" }) {
  const f = prepared(t), job = seedJob(f), hold = path.join(f.root, "runner-may-finish");
  fs.writeFileSync(job.logFile, "");
  const worker = f.startWorker(job, { waitMs, holdFile: hold });
  await until(() => JSON.parse(fs.readFileSync(job.file, "utf8")).status === "running");
  const hook = await f.startHook(f.hookInput({ source: finishWith }));
  fs.writeFileSync(hold, "");
  await sleep(longPendingMs);
  const fed = Date.now();
  const r = await hook.feed();
  assert.equal(r.status, 0, r.stderr);
  const out = await worker;
  return { f, job, out: JSON.parse(out.stdout.trim().split("\n").at(-1) || "{}"), raw: out, afterFeedMs: Date.now() - fed };
}

test("D: auto compact while a worker publishes: the worker waits and keeps its result", options, async (t) => {
  // Longer than the 10 s ordinary lock deadline: only the final publication's wait covers it.
  const { f, job, out, raw } = await workerOverCompact(t, { waitMs: 60_000, longPendingMs: 11_000 });
  assert.equal(out.published, true, raw.stdout + raw.stderr);
  const stored = JSON.parse(fs.readFileSync(job.file, "utf8"));
  assert.equal(stored.status, "completed");
  assert.equal(stored.rendered, "worker result survives compact");
  assert.equal(JSON.parse(fs.readFileSync(job.stateFile, "utf8")).jobs.find((j) => j.id === job.id).status, "completed");
  assert.match(fs.readFileSync(job.logFile, "utf8"), /Final output\nworker result survives compact/);
});

test("D: without the final-publication wait the same compact refuses the result, which the log keeps", options, async (t) => {
  const { f, job, out, raw } = await workerOverCompact(t, { waitMs: 0, longPendingMs: 11_000 });
  assert.equal(out.published, false, raw.stdout + raw.stderr);
  assert.equal(out.error.code, "ESTATELOCKTIMEOUT");
  const stored = JSON.parse(fs.readFileSync(job.file, "utf8"));
  assert.equal(stored.status, "failed", "the exit reporter's ordinary attempt lands once the compact is ready");
  assert.match(stored.errorMessage, /before reporting a terminal result/);
  assert.equal(stored.rendered, undefined, "the result itself was not published");
  const log = fs.readFileSync(job.logFile, "utf8");
  assert.match(log, /Final output\nworker result survives compact/);
  assert.match(log, /was not published to the job record/);
});

test("D: a worker waiting over a resume stops at once when its C is replaced", options, async (t) => {
  const { f, job, out, raw, afterFeedMs } = await workerOverCompact(t, { waitMs: 120_000, longPendingMs: 300, finishWith: "resume" });
  assert.equal(out.published, false, raw.stdout + raw.stderr);
  assert.equal(out.error.code, "ESTATELOCKREFUSED");
  assert.ok(afterFeedMs < 5_000, `stopped ${afterFeedMs} ms after the resume, not at the bound or the ordinary deadline`);
  assert.equal(JSON.parse(fs.readFileSync(job.file, "utf8")).status, "running");
  assert.match(fs.readFileSync(job.logFile, "utf8"), /worker result survives compact/);
});

// Clear: the old SID ends (SessionEnd), a new SID starts. A replay child of
// the harness carries exactly the captured environment, no sourcing.
test("D: clear replay — the old capture works before clear and is refused after it, state unchanged", options, (t) => {
  const f = prepared(t), oldCapture = envMap(fs.readFileSync(f.envFile, "utf8"));
  const replay = (vars, write = false) => {
    const env = { ...f.env, ...vars };
    const code = `const m=await import(${JSON.stringify(pathToFileURL(path.join(f.repo, "plugins/codex/scripts/lib/state.mjs")).href)});const cwd=process.argv[1];let acquired=false,error=null;
      try{const l=m.openStateLock(cwd);const h=l.tryAcquire();acquired=!!h;if(h)l.release(h);if(${write})m.updateState(cwd,s=>{s.config.replayed=true;});}catch(e){error=e.code;}console.log(JSON.stringify({acquired,error}));`;
    const r = spawnSync(process.execPath, ["--import", path.join(f.root, "fixture.mjs"), "--input-type=module", "-e", code, f.workspace], { cwd: f.workspace, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.equal(replay(oldCapture).acquired, true, "positive control before clear");
  assert.equal(f.runFixed("SessionEnd").status, 0);
  const stateFile = path.join(path.dirname(f.consume().fence), "state.json");
  const stateBefore = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : null;
  const replayed = replay(oldCapture, true);
  assert.equal(replayed.acquired, false);
  assert.equal(replayed.error, "ESTATELOCKREFUSED");
  assert.equal(fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : null, stateBefore, "refused replay changed nothing");
  // New SID after clear, with its own transcript.
  const transcript2 = path.join(f.root, "transcript-next.jsonl");
  fs.writeFileSync(transcript2, "");
  f.env.CLAUDE_CODE_SESSION_ID = "session-next";
  const r = f.runHook({}, JSON.stringify(f.hookInput({ source: "clear", session_id: "session-next", transcript_path: transcript2 })), { sessionId: "session-next", transcriptFile: transcript2 });
  assert.equal(r.status, 0, r.stderr);
  const newCapture = envMap(fs.readFileSync(f.envFile, "utf8"));
  assert.equal(newCapture.CODEX_COMPANION_SESSION_ID, "session-next");
  assert.equal(replay(oldCapture).acquired, false, "old SID with old ENV");
  assert.equal(replay({ ...oldCapture, CODEX_COMPANION_LOCK_ADMISSION: newCapture.CODEX_COMPANION_LOCK_ADMISSION }).acquired, false, "old SID worker with the new envelope");
  assert.equal(replay({ ...newCapture, CLAUDE_CODE_SESSION_ID: "session-current" }).acquired, false, "new ENV under the old native SID");
  assert.equal(replay(newCapture).acquired, true, "new SID with its own proven start");
  assert.equal(fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : null, stateBefore);
});

test("D: journey startup → manual compact → auto compact with worker → resume → clear", options, async (t) => {
  const f = prepared(t), startup = fs.readFileSync(f.envFile, "utf8"), c1 = f.readEnvelope().capabilityId;
  assert.equal(f.runHook({}, JSON.stringify(f.hookInput({ source: "compact" }))).status, 0);
  assert.equal(f.readEnvelope().capabilityId, c1, "manual compact keeps C");
  const job = seedJob(f), hold = path.join(f.root, "hold");
  fs.writeFileSync(job.logFile, "");
  const worker = f.startWorker(job, { holdFile: hold });
  await until(() => JSON.parse(fs.readFileSync(job.file, "utf8")).status === "running");
  const auto = await f.startHook(f.hookInput({ source: "compact" }));
  fs.writeFileSync(hold, "");
  await sleep(500);
  assert.equal((await auto.feed()).status, 0);
  assert.equal(JSON.parse((await worker).stdout.trim()).published, true);
  assert.equal(f.readEnvelope().capabilityId, c1, "auto compact keeps C");
  fs.writeFileSync(f.envFile, startup);
  assert.equal(f.consume().acquired, true, "the startup envelope survived two compacts");
  assert.equal(f.runHook({}, JSON.stringify(f.hookInput({ source: "resume" }))).status, 0);
  const c2 = f.readEnvelope().capabilityId;
  assert.notEqual(c2, c1);
  assert.equal(f.consume().acquired, true);
  const resumed = fs.readFileSync(f.envFile, "utf8");
  fs.writeFileSync(f.envFile, startup);
  assert.equal(f.consume().acquired, false, "resume replaced C");
  fs.writeFileSync(f.envFile, resumed);
  assert.equal(f.runFixed("SessionEnd").status, 0);
  assert.equal(f.consume().acquired, false, "clear's SessionEnd revoked C2");
});

for (const gate of [false, true]) {
  test(`Stop without a receipt: gate=${gate} preserves state and only the enabled gate refuses`, options, t => {
    const f = prepared(t);
    assert.equal(f.consume({}, "seed-job").acquired, true);
    const stateFile = path.join(path.dirname(f.fence), "state.json");
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    state.config.stopReviewGate = gate;
    state.jobs[0].status = "running"; // listJobs would reconcile this stale job.
    fs.writeFileSync(stateFile, JSON.stringify(state));
    fs.writeFileSync(f.transcript, "");
    const before = fs.readFileSync(stateFile);
    const result = f.runFixed("Stop", { fast: true });
    assert.equal(result.status, 0, result.stderr);
    if (gate) {
      const output = JSON.parse(result.stdout);
      assert.match(output.systemMessage, /review did not run.*no proven current SessionStart receipt/s);
      assert.match(output.systemMessage, /stop is not blocked/);
      assert.equal(Object.hasOwn(output, "decision"), false);
    } else {
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /fixture-queued is still running/);
    }
    assert.deepEqual(fs.readFileSync(stateFile), before);
    assert.equal(fs.readdirSync(path.join(path.dirname(f.fence), "jobs")).length, 1);
  });
}

test("Stop with the default disabled gate needs no SessionStart or transcript", options, t => {
  const f = fixture(t);
  fs.unlinkSync(f.transcript);
  const result = f.runFixed("Stop");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(fs.existsSync(f.env.CLAUDE_PLUGIN_DATA), false, "readonly Stop must not create state or authority");
});

test("fixed hook reports missing transcript as unproven receipt, not raw ENOENT", options, t => {
  const f = prepared(t);
  fs.unlinkSync(f.transcript);
  const result = f.activate("Stop");
  assert.equal(result.acquired, false);
  assert.match(result.error, /no proven current SessionStart receipt/);
});


for (const stored of ["completed", "dead worker"]) {
  test(`disabled Stop uses readonly effective status: ${stored}`, options, t => {
    const f = prepared(t);
    assert.equal(f.consume({}, "seed-job").acquired, true);
    const dir = path.dirname(f.fence);
    const index = path.join(dir, "state.json"), record = path.join(dir, "jobs/fixture-queued.json");
    const state = JSON.parse(fs.readFileSync(index, "utf8"));
    state.jobs[0].status = "running";
    fs.writeFileSync(index, JSON.stringify(state));
    const job = JSON.parse(fs.readFileSync(record, "utf8"));
    job.status = stored === "completed" ? "completed" : "running";
    job.pid = stored === "completed" ? null : 2147483647;
    fs.writeFileSync(record, JSON.stringify(job));
    const before = [fs.readFileSync(index), fs.readFileSync(record)];
    fs.writeFileSync(f.transcript, "");
    const result = f.runFixed("Stop", { fast: true });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /still running/);
    assert.equal(result.stdout, "");
    assert.deepEqual([fs.readFileSync(index), fs.readFileSync(record)], before);
  });
}
