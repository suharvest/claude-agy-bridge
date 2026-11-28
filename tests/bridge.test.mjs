import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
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
  checkSetup
} = await import('../lib/engine.mjs');

const {
  formatMarkdownReport,
  formatJobStatus,
  formatJobList
} = await import('../lib/render.mjs');

console.log('🧪 Running claude-agy-bridge tests...');

// 1. Binary discovery
console.log('Test 1: Binary Discovery');
const bin = findAgyBin();
assert.ok(bin, 'Should find agy binary');
assert.ok(fs.existsSync(bin), 'Binary path should exist');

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

// 8. Result preservation when job state is lost mid-flight (updateJob throws)
console.log('Test 8: Result preservation when job record is missing during updateJob');
const lostStateDir = path.join(testDir, 'lost-state');
fs.mkdirSync(lostStateDir, { recursive: true });
const lostRes = spawnSync(process.execPath, [binPath, 'task', 'lost-job', '--dir', dummyWorkspace], {
  env: {
    ...process.env,
    CLAUDE_AGY_STATE_DIR: lostStateDir,
    AGY_BIN: defaultStubPath,
    STUB_DELETE_STATE: path.join(lostStateDir, 'jobs.json')
  },
  encoding: 'utf8'
});
assert.equal(lostRes.status, 0, `Expected exit 0, got ${lostRes.status}; stderr=${lostRes.stderr}`);
assert.ok(lostRes.stdout.includes('stub-resp-lost-job'), 'stdout must preserve agy response even if updateJob throws');
assert.ok(lostRes.stderr.includes('agy-bridge: warning:'), 'stderr must log warning on updateJob failure');

console.log('✅ All unit tests passed successfully!');

// Clean up
try {
  fs.rmSync(testDir, { recursive: true, force: true });
} catch {
  // ignore
}
