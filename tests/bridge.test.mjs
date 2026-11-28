import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const binPath = path.resolve(__dirname, '..', 'bin', 'agy-bridge');

// Set isolated test state dir & stub AGY_BIN (never invoke real agy)
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-test-'));
const stateDir = path.join(testDir, 'state');
fs.mkdirSync(stateDir, { recursive: true });
process.env.CLAUDE_AGY_STATE_DIR = stateDir;

const defaultStubPath = path.join(testDir, 'agy-stub.sh');
fs.writeFileSync(
  defaultStubPath,
  `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then
  echo "agy-stub 0.0.1"
  exit 0
fi
prompt=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-p" ]]; then
    prompt="$2"
    shift 2
  else
    shift
  fi
done
if [[ -n "\${STUB_DELETE_STATE:-}" && -f "\$STUB_DELETE_STATE" ]]; then
  rm -f "\$STUB_DELETE_STATE"
fi
exit_code="\${STUB_EXIT_CODE:-0}"
printf '{"response":"stub-resp-%s","conversation_id":"conv-%s","status":"%s"}\n' "$prompt" "$prompt" "$([[ "$exit_code" -eq 0 ]] && echo SUCCESS || echo FAILED)"
exit "$exit_code"
`,
  { mode: 0o755 }
);
process.env.AGY_BIN = defaultStubPath;

const {
  createJob,
  updateJob,
  getJob,
  getLatestJob,
  listJobs,
  resolveResumeSession,
  saveArtifact,
  getStateDir
} = await import('../lib/state.mjs');

const {
  parseAgyOutput,
  findAgyBin,
  resolveSetpriv,
  agyCommand,
  checkSetup
} = await import('../lib/engine.mjs');

const {
  formatMarkdownReport,
  formatJobStatus,
  formatJobList
} = await import('../lib/render.mjs');

console.log('🧪 Running claude-agy-bridge tests...');

// 1. Binary discovery & AGY_BRIDGE_SEARCH_PATH
console.log('Test 1: Binary Discovery & AGY_BRIDGE_SEARCH_PATH');
const bin = findAgyBin();
assert.ok(bin, 'Should find agy binary');
assert.ok(fs.existsSync(bin), 'Binary path should exist');

{
  const emptyPathDir = path.join(testDir, 'empty-path');
  const searchDir = path.join(testDir, 'custom-search-dir');
  const pathAgyDir = path.join(testDir, 'path-agy-dir');
  fs.mkdirSync(emptyPathDir, { recursive: true });
  fs.mkdirSync(searchDir, { recursive: true });
  fs.mkdirSync(pathAgyDir, { recursive: true });

  const searchStub = path.join(searchDir, 'agy');
  const pathStub = path.join(pathAgyDir, 'agy');
  fs.writeFileSync(searchStub, '#!/usr/bin/env bash\necho "search-agy"\n', { mode: 0o755 });
  fs.writeFileSync(pathStub, '#!/usr/bin/env bash\necho "path-agy"\n', { mode: 0o755 });

  const origAgyBin = process.env.AGY_BIN;
  const origPath = process.env.PATH;
  const origSearchPath = process.env.AGY_BRIDGE_SEARCH_PATH;
  try {
    // AGY_BRIDGE_SEARCH_PATH finds stub when AGY_BIN is unset and PATH has no agy
    delete process.env.AGY_BIN;
    process.env.PATH = emptyPathDir;
    process.env.AGY_BRIDGE_SEARCH_PATH = `${path.join(testDir, 'missing-dir')}${path.delimiter}${searchDir}`;
    assert.equal(findAgyBin(), searchStub, 'Should find agy stub via AGY_BRIDGE_SEARCH_PATH');

    // PATH takes precedence over AGY_BRIDGE_SEARCH_PATH
    process.env.PATH = pathAgyDir;
    assert.equal(findAgyBin(), pathStub, 'PATH should take precedence over AGY_BRIDGE_SEARCH_PATH');

    // AGY_BIN takes precedence over PATH and AGY_BRIDGE_SEARCH_PATH
    process.env.AGY_BIN = defaultStubPath;
    assert.equal(findAgyBin(), defaultStubPath, 'AGY_BIN should take highest precedence');

    // Clearing AGY_BRIDGE_SEARCH_PATH falls back to default locations without throwing
    delete process.env.AGY_BIN;
    process.env.PATH = emptyPathDir;
    delete process.env.AGY_BRIDGE_SEARCH_PATH;
    const fallbackUnset = findAgyBin();
    assert.ok(fallbackUnset === null || fs.existsSync(fallbackUnset), 'Fallback (unset) must return existing path or null');

    process.env.AGY_BRIDGE_SEARCH_PATH = '';
    const fallbackEmpty = findAgyBin();
    assert.ok(fallbackEmpty === null || fs.existsSync(fallbackEmpty), 'Fallback (empty) must return existing path or null');
  } finally {
    if (origAgyBin === undefined) delete process.env.AGY_BIN; else process.env.AGY_BIN = origAgyBin;
    if (origPath === undefined) delete process.env.PATH; else process.env.PATH = origPath;
    if (origSearchPath === undefined) delete process.env.AGY_BRIDGE_SEARCH_PATH; else process.env.AGY_BRIDGE_SEARCH_PATH = origSearchPath;
  }
}

// 1b. setpriv configuration (AGY_BRIDGE_SETPRIV & PATH lookup)
console.log('Test 1b: setpriv configuration');
{
  const fakeSetprivDir = path.join(testDir, 'fake-setpriv-dir');
  const emptyDir = path.join(testDir, 'empty-setpriv-path');
  fs.mkdirSync(fakeSetprivDir, { recursive: true });
  fs.mkdirSync(emptyDir, { recursive: true });
  const fakeSetpriv = path.join(fakeSetprivDir, 'setpriv');
  fs.writeFileSync(fakeSetpriv, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });

  const origSetpriv = process.env.AGY_BRIDGE_SETPRIV;
  try {
    // off / 0 / false disables setpriv wrapper
    for (const disabledVal of ['off', 'OFF', '0', 'false', 'False']) {
      process.env.AGY_BRIDGE_SETPRIV = disabledVal;
      assert.equal(resolveSetpriv(process.env, 'linux'), null, `AGY_BRIDGE_SETPRIV=${disabledVal} must disable setpriv`);
      assert.deepEqual(
        agyCommand('/nonexistent/agy', ['-p', 'hi'], process.env, 'linux'),
        ['/nonexistent/agy', ['-p', 'hi']],
        `agyCommand must not wrap with setpriv when AGY_BRIDGE_SETPRIV=${disabledVal}`
      );
    }

    // Explicit path uses that binary when it exists
    process.env.AGY_BRIDGE_SETPRIV = fakeSetpriv;
    assert.equal(resolveSetpriv(process.env, 'linux'), fakeSetpriv);
    assert.deepEqual(
      agyCommand('/nonexistent/agy', ['-p', 'hi'], process.env, 'linux'),
      [fakeSetpriv, ['--pdeathsig', 'TERM', '--', '/nonexistent/agy', '-p', 'hi']]
    );

    // Explicit nonexistent path disables setpriv (does not fall back to PATH)
    process.env.AGY_BRIDGE_SETPRIV = path.join(testDir, 'no-such-setpriv');
    assert.equal(resolveSetpriv({ AGY_BRIDGE_SETPRIV: process.env.AGY_BRIDGE_SETPRIV, PATH: fakeSetprivDir }, 'linux'), null);

    // Unset looks up setpriv in PATH on Linux only
    delete process.env.AGY_BRIDGE_SETPRIV;
    assert.equal(resolveSetpriv({ PATH: fakeSetprivDir }, 'linux'), fakeSetpriv);
    assert.equal(resolveSetpriv({ PATH: emptyDir }, 'linux'), null);
    assert.equal(resolveSetpriv({ PATH: fakeSetprivDir }, 'darwin'), null);
    assert.deepEqual(
      agyCommand('/nonexistent/agy', ['-p', 'hi'], { PATH: fakeSetprivDir }, 'darwin'),
      ['/nonexistent/agy', ['-p', 'hi']]
    );
  } finally {
    if (origSetpriv === undefined) delete process.env.AGY_BRIDGE_SETPRIV; else process.env.AGY_BRIDGE_SETPRIV = origSetpriv;
  }
}

// 2. Output parsing
console.log('Test 2: Output Parsing');
const pureJson = JSON.stringify({
  conversation_id: '12345678-1234-1234-1234-123456789abc',
  status: 'SUCCESS',
  response: 'Hello from agy',
  usage: { input_tokens: 100, output_tokens: 50 }
});
const parsed = parseAgyOutput(pureJson);
assert.equal(parsed.conversation_id, '12345678-1234-1234-1234-123456789abc');
assert.equal(parsed.response, 'Hello from agy');

const noisyOutput = `Some random CLI log line\n${pureJson}\nTrailing log`;
const parsedNoisy = parseAgyOutput(noisyOutput);
assert.equal(parsedNoisy.conversation_id, '12345678-1234-1234-1234-123456789abc');

// 3. State management & Resume resolution
console.log('Test 3: State Management & Resume');
const dummyWorkspace = path.join(testDir, 'workspace');
fs.mkdirSync(dummyWorkspace, { recursive: true });

const job1 = createJob({
  mode: 'task',
  prompt: 'Initial query',
  workspaceRoot: dummyWorkspace
});
assert.ok(job1.id.startsWith('job-'));
assert.equal(job1.status, 'PENDING');

updateJob(job1.id, {
  status: 'SUCCESS',
  agy_conversation_id: 'conv-uuid-1111'
});

const latest = getLatestJob({ workspaceRoot: dummyWorkspace, mustHaveConversation: true });
assert.equal(latest.id, job1.id);
assert.equal(latest.agy_conversation_id, 'conv-uuid-1111');

// Resume by auto
const autoResumed = resolveResumeSession(true, dummyWorkspace);
assert.equal(autoResumed.conversationId, 'conv-uuid-1111');
assert.equal(autoResumed.parentJobId, job1.id);

// Resume by job id
const idResumed = resolveResumeSession(job1.id, dummyWorkspace);
assert.equal(idResumed.conversationId, 'conv-uuid-1111');

// Resume by direct UUID
const uuidResumed = resolveResumeSession('12345678-1234-1234-1234-123456789abc', dummyWorkspace);
assert.equal(uuidResumed.conversationId, '12345678-1234-1234-1234-123456789abc');

// 4. Artifact & Render
console.log('Test 4: Artifact & Render');
const md = formatMarkdownReport({
  job: job1,
  prompt: 'Test prompt',
  resultText: 'All tests pass',
  exitCode: 0,
  durationMs: 1500
});
assert.ok(md.includes('Antigravity Bridge Execution Summary'));
assert.ok(md.includes('All tests pass'));

const savedPath = saveArtifact(job1.id, md);
assert.ok(fs.existsSync(savedPath));
assert.equal(fs.readFileSync(savedPath, 'utf8'), md);

// 5. Setup check
console.log('Test 5: Setup Health Check');
const setupRes = checkSetup();
assert.equal(setupRes.healthy, true);
assert.equal(setupRes.agyBin, defaultStubPath);

// 6. parent_job_id written directly in createJob
console.log('Test 6: parent_job_id written directly in createJob');
const childJob = createJob({
  mode: 'task',
  prompt: 'Follow-up query',
  workspaceRoot: dummyWorkspace,
  parentJobId: job1.id
});
assert.equal(childJob.parent_job_id, job1.id);
assert.equal(getJob(childJob.id).parent_job_id, job1.id);

// 7. Result preservation when state directory is read-only
console.log('Test 7: Result preservation on read-only state directory');
const roStateDir = path.join(testDir, 'ro-state');
fs.mkdirSync(roStateDir, { recursive: true });
fs.chmodSync(roStateDir, 0o555);
try {
  const roOk = spawnSync(process.execPath, [binPath, 'task', 'ro-ok', '--dir', dummyWorkspace], {
    env: { ...process.env, CLAUDE_AGY_STATE_DIR: roStateDir, AGY_BIN: defaultStubPath },
    encoding: 'utf8'
  });
  assert.equal(roOk.status, 0, `Expected exit 0, got ${roOk.status}; stderr=${roOk.stderr}`);
  assert.ok(roOk.stdout.includes('stub-resp-ro-ok'), 'stdout must still contain agy response');
  assert.ok(roOk.stderr.includes('agy-bridge: warning:'), 'stderr must log warning');

  const roFail = spawnSync(process.execPath, [binPath, 'task', 'ro-fail', '--dir', dummyWorkspace], {
    env: {
      ...process.env,
      CLAUDE_AGY_STATE_DIR: roStateDir,
      AGY_BIN: defaultStubPath,
      STUB_EXIT_CODE: '7'
    },
    encoding: 'utf8'
  });
  assert.equal(roFail.status, 7, `Expected exit 7 (agy exit code), got ${roFail.status}`);
  assert.ok(roFail.stdout.includes('stub-resp-ro-fail'), 'stdout must still contain agy response on non-zero exit');
  assert.ok(roFail.stderr.includes('agy-bridge: warning:'), 'stderr must log warning');
} finally {
  fs.chmodSync(roStateDir, 0o700);
}

// 8. updateJob upsert with seed when job file disappears mid-flight
console.log('Test 8: updateJob upsert with seed when job file is removed mid-flight');
const upsertStateDir = path.join(testDir, 'upsert-state');
fs.mkdirSync(upsertStateDir, { recursive: true });
const removeAllJobsStub = path.join(testDir, 'agy-stub-rm.sh');
fs.writeFileSync(
  removeAllJobsStub,
  `#!/usr/bin/env bash
rm -f "\${CLAUDE_AGY_STATE_DIR}/jobs/"*.json
printf '{"response":"stub-resp-upserted","conversation_id":"conv-upserted","status":"SUCCESS"}\n'
`,
  { mode: 0o755 }
);
const upsertRes = spawnSync(process.execPath, [binPath, 'task', 'upsert-job', '--dir', dummyWorkspace], {
  env: {
    ...process.env,
    CLAUDE_AGY_STATE_DIR: upsertStateDir,
    AGY_BIN: removeAllJobsStub
  },
  encoding: 'utf8'
});
assert.equal(upsertRes.status, 0, `Expected exit 0, got ${upsertRes.status}; stderr=${upsertRes.stderr}`);
assert.ok(upsertRes.stdout.includes('stub-resp-upserted'), 'stdout must contain agy response');
assert.equal(upsertRes.stderr.trim(), '', 'upsert should succeed cleanly without warning');
const prevStateEnv = process.env.CLAUDE_AGY_STATE_DIR;
process.env.CLAUDE_AGY_STATE_DIR = upsertStateDir;
try {
  const recovered = listJobs({ workspaceRoot: dummyWorkspace, limit: 10 });
  assert.equal(recovered.length, 1, 'upserted job must be persisted to per-job file');
  assert.equal(recovered[0].status, 'SUCCESS');
  assert.equal(recovered[0].agy_conversation_id, 'conv-upserted');
} finally {
  process.env.CLAUDE_AGY_STATE_DIR = prevStateEnv;
}

// 9. Legacy jobs.json read-only compatibility & lazy migration
console.log('Test 9: Legacy jobs.json compatibility & lazy migration');
const legacyStateDir = path.join(testDir, 'legacy-state');
fs.mkdirSync(legacyStateDir, { recursive: true });
const legacyJobsFile = path.join(legacyStateDir, 'jobs.json');
const legacyPayload = JSON.stringify(
  {
    version: 1,
    jobs: [
      {
        id: 'job-20260101000000-leg001',
        mode: 'task',
        prompt: 'Legacy job 1',
        write: false,
        workspace_root: dummyWorkspace,
        agy_conversation_id: 'conv-legacy-1',
        status: 'PENDING',
        created_at: '2026-01-01T00:00:00.000Z'
      },
      {
        id: 'job-20260101000001-leg002',
        mode: 'task',
        prompt: 'Legacy job 2',
        write: false,
        workspace_root: dummyWorkspace,
        agy_conversation_id: 'conv-legacy-2',
        status: 'SUCCESS',
        created_at: '2026-01-01T00:00:01.000Z'
      }
    ]
  },
  null,
  2
);
fs.writeFileSync(legacyJobsFile, legacyPayload, 'utf8');
process.env.CLAUDE_AGY_STATE_DIR = legacyStateDir;
try {
  const before = listJobs({ workspaceRoot: dummyWorkspace, limit: 10 });
  assert.equal(before.length, 2);
  assert.equal(before[0].id, 'job-20260101000001-leg002');
  assert.equal(before[1].id, 'job-20260101000000-leg001');

  // Update legacy job -> lazily writes per-job file, leaves legacy jobs.json untouched
  updateJob('job-20260101000000-leg001', { status: 'SUCCESS' });
  assert.equal(fs.readFileSync(legacyJobsFile, 'utf8'), legacyPayload, 'legacy jobs.json must not be modified');
  assert.ok(fs.existsSync(path.join(legacyStateDir, 'jobs', 'job-20260101000000-leg001.json')));
  assert.equal(getJob('job-20260101000000-leg001').status, 'SUCCESS', 'per-job file must take precedence');
  assert.equal(listJobs({ workspaceRoot: dummyWorkspace, limit: 10 }).length, 2, 'merged list must deduplicate same ID');
} finally {
  process.env.CLAUDE_AGY_STATE_DIR = prevStateEnv;
}

// 10. Retention policy: prune >200 terminal per-job files only; keep PENDING and artifacts
console.log('Test 10: Retention policy (>200 jobs, terminal only, artifacts preserved)');
const pruneStateDir = path.join(testDir, 'prune-state');
fs.mkdirSync(path.join(pruneStateDir, 'jobs'), { recursive: true });
fs.mkdirSync(path.join(pruneStateDir, 'artifacts'), { recursive: true });
// Seed 202 older jobs directly: oldest is PENDING, second-oldest is SUCCESS with artifact, next 200 are SUCCESS
const baseMs = Date.parse('2026-06-01T00:00:00.000Z');
for (let i = 0; i < 202; i++) {
  const id = `job-20260601000000-${String(i).padStart(6, '0')}`;
  const status = i === 0 ? 'PENDING' : 'SUCCESS';
  const rec = {
    id,
    mode: 'task',
    prompt: `p-${i}`,
    write: false,
    workspace_root: dummyWorkspace,
    agy_conversation_id: `c-${i}`,
    status,
    created_at: new Date(baseMs + i * 1000).toISOString()
  };
  fs.writeFileSync(path.join(pruneStateDir, 'jobs', `${id}.json`), JSON.stringify(rec), 'utf8');
}
const prunedArtifact = path.join(pruneStateDir, 'artifacts', 'job-20260601000000-000001.md');
fs.writeFileSync(prunedArtifact, '# artifact', 'utf8');
process.env.CLAUDE_AGY_STATE_DIR = pruneStateDir;
try {
  // Creating one more job triggers pruning (total 203 -> index 200..202 are i=2, i=1, i=0)
  createJob({ mode: 'task', prompt: 'newest', workspaceRoot: dummyWorkspace });
  assert.ok(fs.existsSync(path.join(pruneStateDir, 'jobs', 'job-20260601000000-000000.json')), 'PENDING job beyond 200 must NOT be pruned');
  assert.ok(!fs.existsSync(path.join(pruneStateDir, 'jobs', 'job-20260601000000-000001.json')), 'terminal job beyond 200 must be pruned');
  assert.ok(!fs.existsSync(path.join(pruneStateDir, 'jobs', 'job-20260601000000-000002.json')), 'terminal job beyond 200 must be pruned');
  assert.ok(fs.existsSync(path.join(pruneStateDir, 'jobs', 'job-20260601000000-000003.json')), 'job within top 200 must remain');
  assert.ok(fs.existsSync(prunedArtifact), 'artifact must NOT be deleted when job file is pruned');
} finally {
  process.env.CLAUDE_AGY_STATE_DIR = prevStateEnv;
}

// 11. Concurrency test: N=10 simultaneous agy-bridge task processes sharing one state dir
console.log('Test 11: Concurrency test (N=10 simultaneous agy-bridge tasks)');
const concStateDir = path.join(testDir, 'conc-state');
fs.mkdirSync(concStateDir, { recursive: true });
const concStubPath = path.join(testDir, 'agy-stub-conc.sh');
fs.writeFileSync(
  concStubPath,
  `#!/usr/bin/env bash
prompt=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-p" ]]; then
    prompt="$2"
    shift 2
  else
    shift
  fi
done
sleep 0.15
printf '{"response":"ok-%s","conversation_id":"c-%s","status":"SUCCESS"}\n' "$prompt" "$prompt"
`,
  { mode: 0o755 }
);
const N = 10;
const concProcs = Array.from({ length: N }, (_, i) => new Promise((resolve) => {
  const n = i + 1;
  const child = spawn(process.execPath, [binPath, 'task', String(n), '--dir', dummyWorkspace], {
    env: { ...process.env, CLAUDE_AGY_STATE_DIR: concStateDir, AGY_BIN: concStubPath },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d.toString('utf8'); });
  child.stderr.on('data', d => { stderr += d.toString('utf8'); });
  child.on('close', (code) => resolve({ n, code, stdout, stderr }));
}));
const concResults = await Promise.all(concProcs);
for (const r of concResults) {
  assert.equal(r.code, 0, `Concurrent task ${r.n} failed with exit ${r.code}: ${r.stderr}`);
  assert.ok(r.stdout.includes(`ok-${r.n}`), `Concurrent task ${r.n} stdout missing ok-${r.n}`);
}
process.env.CLAUDE_AGY_STATE_DIR = concStateDir;
try {
  const concJobs = listJobs({ workspaceRoot: dummyWorkspace, limit: 50 });
  assert.equal(concJobs.length, N, `Expected ${N} job records, got ${concJobs.length}`);
  for (const j of concJobs) {
    assert.equal(j.status, 'SUCCESS', `Job ${j.id} expected SUCCESS, got ${j.status}`);
    assert.ok(j.artifact_file && fs.existsSync(j.artifact_file), `Artifact missing for job ${j.id}`);
  }
  const artifacts = fs.readdirSync(path.join(concStateDir, 'artifacts')).filter(f => f.endsWith('.md'));
  assert.equal(artifacts.length, N, `Expected ${N} artifact files, got ${artifacts.length}`);
} finally {
  process.env.CLAUDE_AGY_STATE_DIR = prevStateEnv;
}

// 12. Signal handling & process group cleanup (SIGTERM, SIGINT, SIGHUP, TIMEOUT)
console.log('Test 12: Signal handling & process group cleanup (TERM/INT/HUP/TIMEOUT)');
const sleepStubPath = path.join(testDir, 'agy-stub-sleep.sh');
fs.writeFileSync(
  sleepStubPath,
  `#!/usr/bin/env bash
sleep 300 &
sleep_pid=$!
printf '%s %s\n' "$$" "$sleep_pid" > "\${STUB_PID_FILE}.tmp"
mv "\${STUB_PID_FILE}.tmp" "\${STUB_PID_FILE}"
sleep 300
`,
  { mode: 0o755 }
);

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, 'utf8').trim();
    }
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitForPidDead(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

async function runSignalCase({ name, signalToSend, timeoutSec, expectedExitCode, expectedStatus }) {
  const caseStateDir = path.join(testDir, `sig-state-${name}`);
  fs.mkdirSync(caseStateDir, { recursive: true });
  const pidFile = path.join(testDir, `pids-${name}.txt`);
  const cliArgs = [binPath, 'task', `sig-${name}`, '--dir', dummyWorkspace];
  if (timeoutSec) {
    cliArgs.push('--timeout', String(timeoutSec));
  }

  let stubPid = null;
  let sleepPid = null;
  const child = spawn(process.execPath, cliArgs, {
    env: {
      ...process.env,
      CLAUDE_AGY_STATE_DIR: caseStateDir,
      AGY_BIN: sleepStubPath,
      STUB_PID_FILE: pidFile
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d.toString('utf8'); });
  child.stderr.on('data', d => { stderr += d.toString('utf8'); });

  const closePromise = new Promise(resolve => {
    child.on('close', (code, sig) => resolve({ code, sig }));
  });

  try {
    const pidLine = await waitForFile(pidFile, 5000);
    [stubPid, sleepPid] = pidLine.split(/\s+/).map(v => Number.parseInt(v, 10));
    assert.ok(Number.isInteger(stubPid) && stubPid > 0, `${name}: valid stubPid`);
    assert.ok(Number.isInteger(sleepPid) && sleepPid > 0, `${name}: valid sleepPid`);
    assert.ok(isPidAlive(stubPid), `${name}: stubPid should be alive before stop`);
    assert.ok(isPidAlive(sleepPid), `${name}: sleepPid should be alive before stop`);

    if (signalToSend) {
      process.kill(child.pid, signalToSend);
    }

    const { code, sig } = await closePromise;
    assert.equal(sig, null, `${name}: bridge should exit cleanly with code, not raw signal ${sig}`);
    assert.equal(code, expectedExitCode, `${name}: expected exit ${expectedExitCode}, got ${code}; stderr=${stderr}`);
    assert.ok(stdout.includes('Antigravity Bridge Execution Summary'), `${name}: stdout should contain markdown summary`);

    const stubDead = await waitForPidDead(stubPid, 1000);
    const sleepDead = await waitForPidDead(sleepPid, 1000);
    assert.ok(stubDead, `${name}: stub process ${stubPid} must be dead`);
    assert.ok(sleepDead, `${name}: sleep child ${sleepPid} must be dead`);

    const jobFiles = fs.readdirSync(path.join(caseStateDir, 'jobs')).filter(f => f.endsWith('.json'));
    assert.equal(jobFiles.length, 1, `${name}: expected 1 job file`);
    const savedJob = JSON.parse(fs.readFileSync(path.join(caseStateDir, 'jobs', jobFiles[0]), 'utf8'));
    assert.equal(savedJob.status, expectedStatus, `${name}: expected status ${expectedStatus}, got ${savedJob.status}`);
    assert.equal(savedJob.exit_code, expectedExitCode, `${name}: saved exit_code mismatch`);
    assert.ok(savedJob.artifact_file && fs.existsSync(savedJob.artifact_file), `${name}: artifact must exist`);
  } finally {
    // Safety cleanup strictly for PIDs created by this test case
    for (const pid of [sleepPid, stubPid, child.pid]) {
      if (pid && isPidAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
      }
    }
  }
}

await Promise.all([
  runSignalCase({
    name: 'term',
    signalToSend: 'SIGTERM',
    expectedExitCode: 128 + os.constants.signals.SIGTERM,
    expectedStatus: 'KILLED'
  }),
  runSignalCase({
    name: 'int',
    signalToSend: 'SIGINT',
    expectedExitCode: 128 + os.constants.signals.SIGINT,
    expectedStatus: 'KILLED'
  }),
  runSignalCase({
    name: 'hup',
    signalToSend: 'SIGHUP',
    expectedExitCode: 128 + os.constants.signals.SIGHUP,
    expectedStatus: 'KILLED'
  }),
  runSignalCase({
    name: 'timeout',
    timeoutSec: 1,
    expectedExitCode: 124,
    expectedStatus: 'TIMEOUT'
  })
]);

// 13. Normal exit cleans up lingering process group descendants
console.log('Test 13: Normal exit cleans up lingering process group descendants');
const orphanStateDir = path.join(testDir, 'orphan-state');
fs.mkdirSync(orphanStateDir, { recursive: true });
const orphanPidFile = path.join(testDir, 'orphan-pid.txt');
const orphanStubPath = path.join(testDir, 'agy-stub-orphan.sh');
fs.writeFileSync(
  orphanStubPath,
  `#!/usr/bin/env bash
sleep 300 </dev/null >/dev/null 2>&1 &
sleep_pid=$!
printf '%s\n' "$sleep_pid" > "\${STUB_PID_FILE}.tmp"
mv "\${STUB_PID_FILE}.tmp" "\${STUB_PID_FILE}"
printf '{"response":"ok-orphan-cleanup","conversation_id":"c-orphan","status":"SUCCESS"}\n'
exit 0
`,
  { mode: 0o755 }
);
const orphanRes = spawnSync(process.execPath, [binPath, 'task', 'orphan-test', '--dir', dummyWorkspace], {
  env: {
    ...process.env,
    CLAUDE_AGY_STATE_DIR: orphanStateDir,
    AGY_BIN: orphanStubPath,
    STUB_PID_FILE: orphanPidFile
  },
  encoding: 'utf8'
});
assert.equal(orphanRes.status, 0, `Expected exit 0, got ${orphanRes.status}; stderr=${orphanRes.stderr}`);
assert.ok(orphanRes.stdout.includes('ok-orphan-cleanup'));
const orphanSleepPid = Number.parseInt(fs.readFileSync(orphanPidFile, 'utf8').trim(), 10);
try {
  const orphanDead = await waitForPidDead(orphanSleepPid, 2000);
  assert.ok(orphanDead, `Lingering descendant ${orphanSleepPid} should be terminated on normal exit`);
} finally {
  if (orphanSleepPid && isPidAlive(orphanSleepPid)) {
    try { process.kill(orphanSleepPid, 'SIGKILL'); } catch { /* ignore */ }
  }
}

// 14. Launch guard PreToolUse hook (table-driven)
console.log('Test 14: Launch guard PreToolUse hook (table-driven)');
const hookPath = path.resolve(__dirname, '..', 'hooks', 'agy-launch-guard.mjs');
const expectedDenyReason =
  'agy-bridge task 必须用 run_in_background: true 启动，命令末尾不要加 &；多个任务在同一条消息里发多个 Bash 调用，或写成 a & b & wait。否则任务完成时主线程收不到通知。';

const hookCases = [
  // Deny cases
  {
    name: 'background & without run_in_background',
    input: { tool_name: 'Bash', tool_input: { command: 'agy-bridge task "x" --write > l 2>&1 &' } },
    expectDecision: 'deny'
  },
  {
    name: 'setsid wrapper with &',
    input: { tool_name: 'Bash', tool_input: { command: 'setsid agy-bridge task x &' } },
    expectDecision: 'deny'
  },
  {
    name: 'chained cd && nohup full-path agy-bridge task',
    input: {
      tool_name: 'Bash',
      tool_input: { command: 'cd d && nohup /nonexistent/bin/agy-bridge task x > l 2>&1 & echo $!' }
    },
    expectDecision: 'deny'
  },
  {
    name: 'foreground without & and run_in_background unset',
    input: { tool_name: 'Bash', tool_input: { command: 'agy-bridge task "x" --write' } },
    expectDecision: 'deny'
  },
  {
    name: 'env VAR=... wrapper without run_in_background',
    input: { tool_name: 'Bash', tool_input: { command: 'env FOO=1 BAR="a b" agy-bridge task x' } },
    expectDecision: 'deny'
  },
  {
    name: 'timeout N wrapper without run_in_background',
    input: { tool_name: 'Bash', tool_input: { command: 'timeout 60 agy-bridge task x' } },
    expectDecision: 'deny'
  },
  {
    name: 'subshell $(agy-bridge task x) without run_in_background',
    input: { tool_name: 'Bash', tool_input: { command: 'out=$(agy-bridge task x)' } },
    expectDecision: 'deny'
  },
  {
    name: 'run_in_background explicitly false',
    input: { tool_name: 'Bash', tool_input: { command: 'agy-bridge task x', run_in_background: false } },
    expectDecision: 'deny'
  },
  // Allow cases
  {
    name: 'run_in_background: true (direct task)',
    input: { tool_name: 'Bash', tool_input: { command: 'agy-bridge task "x" --write', run_in_background: true } },
    expectDecision: 'allow'
  },
  {
    name: 'run_in_background: true (chained nohup full-path)',
    input: {
      tool_name: 'Bash',
      tool_input: {
        command: 'cd d && nohup /nonexistent/bin/agy-bridge task x',
        run_in_background: true
      }
    },
    expectDecision: 'allow'
  },
  {
    name: 'run_in_background: true but detached with & and no wait',
    input: {
      tool_name: 'Bash',
      tool_input: { command: 'agy-bridge task x --write > l 2>&1 & echo $!', run_in_background: true }
    },
    expectDecision: 'deny'
  },
  {
    name: 'run_in_background: true with a & b & wait',
    input: {
      tool_name: 'Bash',
      tool_input: {
        command: 'agy-bridge task a > a.log 2>&1 & agy-bridge task b > b.log 2>&1 & wait',
        run_in_background: true
      }
    },
    expectDecision: 'allow'
  },
  {
    name: 'run_in_background: true with 2>&1 and && only',
    input: {
      tool_name: 'Bash',
      tool_input: { command: 'cd d && agy-bridge task x > l 2>&1', run_in_background: true }
    },
    expectDecision: 'allow'
  },
  {
    name: 'heredoc body mentioning `agy-bridge task` and & is data',
    input: {
      tool_name: 'Bash',
      tool_input: { command: "cat >> notes.md <<'EOF'\n拦截 `agy-bridge task` 与 a & b\nagy-bridge task x &\nEOF\necho done" }
    },
    expectDecision: 'allow'
  },
  {
    name: 'real launch after a heredoc is still denied',
    input: {
      tool_name: 'Bash',
      tool_input: { command: "cat > t.md <<EOF\nbrief\nEOF\nagy-bridge task \"按 t.md 执行\" > l 2>&1 & echo $!" }
    },
    expectDecision: 'deny'
  },
  {
    name: 'agy-bridge status subcommand',
    input: { tool_name: 'Bash', tool_input: { command: 'agy-bridge status' } },
    expectDecision: 'allow'
  },
  {
    name: 'agy-bridge list subcommand',
    input: { tool_name: 'Bash', tool_input: { command: 'agy-bridge list' } },
    expectDecision: 'allow'
  },
  {
    name: 'grep single-quoted agy-bridge task',
    input: { tool_name: 'Bash', tool_input: { command: "grep -n 'agy-bridge task' f" } },
    expectDecision: 'allow'
  },
  {
    name: 'echo double-quoted agy-bridge task',
    input: { tool_name: 'Bash', tool_input: { command: 'echo "agy-bridge task"' } },
    expectDecision: 'allow'
  },
  {
    name: 'echo double-quoted with semicolon inside quotes',
    input: { tool_name: 'Bash', tool_input: { command: 'echo "a; agy-bridge task x"' } },
    expectDecision: 'allow'
  },
  {
    name: 'non-Bash tool (Read)',
    input: { tool_name: 'Read', tool_input: { command: 'agy-bridge task x' } },
    expectDecision: 'allow'
  },
  {
    name: 'malformed JSON stdin allowed',
    rawInput: '{not-valid-json',
    expectDecision: 'allow'
  }
];

for (const tc of hookCases) {
  const stdinText = tc.rawInput !== undefined ? tc.rawInput : JSON.stringify(tc.input);
  const res = spawnSync(process.execPath, [hookPath], {
    input: stdinText,
    encoding: 'utf8'
  });
  assert.equal(res.status, 0, `Hook case '${tc.name}' must exit 0, got ${res.status}; stderr=${res.stderr}`);
  const out = res.stdout.trim();
  if (tc.expectDecision === 'deny') {
    assert.ok(out.length > 0, `Hook case '${tc.name}' expected deny JSON, got empty stdout`);
    const parsedOut = JSON.parse(out);
    assert.equal(parsedOut.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(parsedOut.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(parsedOut.hookSpecificOutput.permissionDecisionReason, expectedDenyReason);
    console.log(`  [PASS] deny  | ${tc.name}`);
  } else {
    assert.equal(out, '', `Hook case '${tc.name}' expected empty stdout (allow), got: ${out}`);
    console.log(`  [PASS] allow | ${tc.name}`);
  }
}

console.log('Test 15: SIGKILL guard for agy / agy-bridge (table-driven, fake ps lookup)');
{
  const { sigkillsAgy, evaluateHookInput, KILL_DENY_REASON } = await import(hookPath);
  const procs = {
    111: 'node /nonexistent/bin/agy-bridge task "x" --write',
    222: '/nonexistent/bin/agy -p x --output-format json',
    333: 'sleep 5'
  };
  const groups = { 444: '444 /nonexistent/bin/agy -p x', 555: '555 cargo test' };
  const lookup = { pid: p => procs[p] || '', group: g => groups[g] || '' };
  const killCases = [
    ['kill -9 111 222', true],
    ['kill -KILL 222', true],
    ['kill -s KILL 111', true],
    ['kill -9 -444', true],
    ['pkill -9 -f "agy-bridge task"', true],
    ["ps -eo pid,args | grep agy-bridge | awk '{print $1}' | xargs kill -9", true],
    ['kill -9 $(pgrep -f agy)', true],
    ['cd d && kill -9 333; echo agy', false],
    ['kill -9 333', false],
    ['kill -9 -555', false],
    ['kill -TERM 111 222', false],
    ['kill 111', false],
    ['kill -TERM -444', false],
    ["cat > n.md <<'EOF'\nkill -9 111 (agy)\nEOF", false]
  ];
  for (const [cmd, expected] of killCases) {
    assert.equal(sigkillsAgy(cmd, lookup), expected, `sigkillsAgy(${JSON.stringify(cmd)}) expected ${expected}`);
    const out = evaluateHookInput({ tool_name: 'Bash', tool_input: { command: cmd } }, lookup);
    if (expected) {
      assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecisionReason, KILL_DENY_REASON);
    } else {
      assert.equal(out, null, `expected allow for ${JSON.stringify(cmd)}`);
    }
    console.log(`  [PASS] ${expected ? 'deny ' : 'allow'} | ${cmd.replace(/\n/g, '⏎')}`);
  }
}

// 16. install.sh / uninstall.sh isolated path configuration
console.log('Test 16: install.sh / uninstall.sh isolated path configuration');
{
  const repoRoot = path.resolve(__dirname, '..');
  const installScript = path.join(repoRoot, 'install.sh');
  const uninstallScript = path.join(repoRoot, 'uninstall.sh');

  function lstatExists(p) {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  }

  function cleanEnv(overrides) {
    const env = { ...process.env };
    delete env.PREFIX;
    delete env.CLAUDE_CONFIG_DIR;
    delete env.AGY_BRIDGE_SKILL_DIRS;
    delete env.AGY_BRIDGE_BIN_DIR;
    return { ...env, ...overrides };
  }

  // Case A: Explicit overrides (HOME, CLAUDE_CONFIG_DIR, AGY_BRIDGE_SKILL_DIRS, AGY_BRIDGE_BIN_DIR)
  const customRoot = path.join(testDir, 'install-custom');
  const customHome = path.join(customRoot, 'home');
  const customClaudeDir = path.join(customHome, 'my-claude');
  const skillDirA = path.join(customHome, 'skills-a');
  const skillDirB = path.join(customHome, 'skills-b');
  const customBinDir = path.join(customHome, 'my-bin');
  const customStateDir = path.join(customHome, 'state');
  const customXdgConfig = path.join(customHome, '.config');
  fs.mkdirSync(customHome, { recursive: true });

  const customEnv = cleanEnv({
    HOME: customHome,
    CLAUDE_CONFIG_DIR: customClaudeDir,
    AGY_BRIDGE_SKILL_DIRS: `${skillDirA}:${skillDirB}`,
    AGY_BRIDGE_BIN_DIR: customBinDir,
    AGY_BIN: defaultStubPath,
    CLAUDE_AGY_STATE_DIR: customStateDir,
    XDG_CONFIG_HOME: customXdgConfig
  });

  const installRes = spawnSync('bash', [installScript], {
    cwd: repoRoot,
    env: customEnv,
    encoding: 'utf8'
  });
  assert.equal(installRes.status, 0, `install.sh failed: stdout=${installRes.stdout}\nstderr=${installRes.stderr}`);

  const expectedLinks = [
    { link: path.join(customBinDir, 'agy-bridge'), target: path.join(repoRoot, 'bin', 'agy-bridge') },
    { link: path.join(skillDirA, 'agy-bridge'), target: path.join(repoRoot, 'skills', 'agy-bridge') },
    { link: path.join(skillDirB, 'agy-bridge'), target: path.join(repoRoot, 'skills', 'agy-bridge') },
    { link: path.join(customClaudeDir, 'commands', 'agy.md'), target: path.join(repoRoot, 'commands', 'agy.md') },
    { link: path.join(customClaudeDir, 'hooks', 'agy-launch-guard.mjs'), target: path.join(repoRoot, 'hooks', 'agy-launch-guard.mjs') }
  ];

  for (const { link, target } of expectedLinks) {
    assert.ok(lstatExists(link), `Expected symlink to exist: ${link}`);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), `Expected symlink: ${link}`);
    assert.equal(fs.readlinkSync(link), target, `Unexpected symlink target for ${link}`);
    assert.ok(link.startsWith(customHome + path.sep), `Link must be inside temp HOME: ${link}`);
    console.log(`  [CREATED] ${path.relative(customHome, link)} -> ${path.relative(repoRoot, target)}`);
  }

  // Hook registration hint uses $CLAUDE_HOME
  assert.ok(
    installRes.stdout.includes(`node ${customClaudeDir}/hooks/agy-launch-guard.mjs`),
    'install.sh hook hint must use $CLAUDE_HOME for hook path'
  );
  assert.ok(
    installRes.stdout.includes(`${customClaudeDir}/settings.json`),
    'install.sh hook hint must use $CLAUDE_HOME for settings.json'
  );

  // Default locations inside customHome were NOT written when overridden
  assert.ok(!lstatExists(path.join(customHome, '.claude')), 'Default .claude must not be created when CLAUDE_CONFIG_DIR is set');
  assert.ok(!lstatExists(path.join(customHome, '.gemini')), '.gemini must not be created');
  assert.ok(!lstatExists(path.join(customHome, '.local')), 'Default .local must not be created when AGY_BRIDGE_BIN_DIR is set');

  const uninstallRes = spawnSync('bash', [uninstallScript], {
    cwd: repoRoot,
    env: customEnv,
    encoding: 'utf8'
  });
  assert.equal(uninstallRes.status, 0, `uninstall.sh failed: stdout=${uninstallRes.stdout}\nstderr=${uninstallRes.stderr}`);

  for (const { link } of expectedLinks) {
    assert.ok(!lstatExists(link), `Expected symlink to be removed after uninstall: ${link}`);
    console.log(`  [REMOVED] ${path.relative(customHome, link)}`);
  }

  // Case B: Defaults under isolated temp HOME (no override vars)
  const defaultHome = path.join(testDir, 'install-default-home');
  fs.mkdirSync(defaultHome, { recursive: true });
  const defaultEnv = cleanEnv({
    HOME: defaultHome,
    AGY_BIN: defaultStubPath,
    CLAUDE_AGY_STATE_DIR: path.join(defaultHome, 'state'),
    XDG_CONFIG_HOME: path.join(defaultHome, '.config')
  });

  const defInstall = spawnSync('bash', [installScript], {
    cwd: repoRoot,
    env: defaultEnv,
    encoding: 'utf8'
  });
  assert.equal(defInstall.status, 0, `default install.sh failed: ${defInstall.stderr}`);

  const defaultLinks = [
    path.join(defaultHome, '.local', 'bin', 'agy-bridge'),
    path.join(defaultHome, '.claude', 'skills', 'agy-bridge'),
    path.join(defaultHome, '.claude', 'commands', 'agy.md'),
    path.join(defaultHome, '.claude', 'hooks', 'agy-launch-guard.mjs')
  ];
  for (const link of defaultLinks) {
    assert.ok(lstatExists(link) && fs.lstatSync(link).isSymbolicLink(), `Expected default symlink: ${link}`);
  }
  assert.ok(!lstatExists(path.join(defaultHome, '.gemini')), 'Default install must not touch .gemini');

  const defUninstall = spawnSync('bash', [uninstallScript], {
    cwd: repoRoot,
    env: defaultEnv,
    encoding: 'utf8'
  });
  assert.equal(defUninstall.status, 0, `default uninstall.sh failed: ${defUninstall.stderr}`);
  for (const link of defaultLinks) {
    assert.ok(!lstatExists(link), `Expected default symlink removed: ${link}`);
  }
}

console.log('✅ All unit tests passed successfully!');

// Clean up
try {
  fs.rmSync(testDir, { recursive: true, force: true });
} catch {
  // ignore
}
