import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Set isolated test state dir
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-test-'));
process.env.CLAUDE_AGY_STATE_DIR = testDir;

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
assert.ok(setupRes.agyBin);

console.log('✅ All unit tests passed successfully!');

// Clean up
try {
  fs.rmSync(testDir, { recursive: true, force: true });
} catch {
  // ignore
}
