import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const MAX_JOBS = 200;
const TERMINAL_STATUSES = new Set(['SUCCESS', 'FAILED', 'ERROR', 'KILLED', 'TIMEOUT']);

let lastCreatedAtMs = 0;

/**
 * Get base directory for state storage.
 * Honors CLAUDE_AGY_STATE_DIR or XDG_CONFIG_HOME.
 */
export function getStateDir() {
  if (process.env.CLAUDE_AGY_STATE_DIR) {
    return path.resolve(process.env.CLAUDE_AGY_STATE_DIR);
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configHome, 'claude-agy-bridge');
}

/**
 * Ensure state directory, jobs directory, and artifacts directory exist.
 */
export function ensureStateDir() {
  const dir = getStateDir();
  const artifactsDir = path.join(dir, 'artifacts');
  const jobsDir = path.join(dir, 'jobs');
  if (!fs.existsSync(artifactsDir)) {
    fs.mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
  }
  if (!fs.existsSync(jobsDir)) {
    fs.mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  }
  return { dir, artifactsDir, jobsDir };
}

/**
 * Resolve the per-job state file path safely.
 */
function getJobFilePath(jobsDir, jobId) {
  if (
    !jobId ||
    typeof jobId !== 'string' ||
    jobId.includes('/') ||
    jobId.includes('\\') ||
    jobId === '.' ||
    jobId === '..'
  ) {
    return null;
  }
  return path.join(jobsDir, `${jobId}.json`);
}

/**
 * Read a single per-job JSON file safely.
 */
function readPerJobFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Read legacy jobs.json (read-only compatibility). Never mutates jobs.json.
 */
function readLegacyJobs(dir) {
  const jobsFile = path.join(dir, 'jobs.json');
  if (!fs.existsSync(jobsFile)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(jobsFile, 'utf8');
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.jobs)) {
      return [];
    }
    return parsed.jobs.filter(j => j && typeof j === 'object' && typeof j.id === 'string');
  } catch {
    return [];
  }
}

/**
 * Atomically write a single job record to <jobsDir>/<id>.json via temp file + rename.
 */
function writeJobFile(jobsDir, job) {
  const targetFile = getJobFilePath(jobsDir, job.id);
  if (!targetFile) {
    throw new Error(`Invalid job ID: ${job.id}`);
  }
  const tempFile = path.join(
    jobsDir,
    `.${job.id}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  const payload = JSON.stringify(job, null, 2) + '\n';
  try {
    fs.writeFileSync(tempFile, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempFile, targetFile);
  } catch (err) {
    try {
      fs.unlinkSync(tempFile);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Load all jobs by scanning jobs/*.json and merging legacy jobs.json
 * (per-job file wins on same ID), sorted by created_at descending.
 */
function loadAllJobs() {
  const dir = getStateDir();
  const jobsDir = path.join(dir, 'jobs');
  const byId = new Map();

  if (fs.existsSync(jobsDir)) {
    let entries = [];
    try {
      entries = fs.readdirSync(jobsDir);
    } catch {
      entries = [];
    }
    for (const name of entries) {
      if (name.startsWith('.') || !name.endsWith('.json')) continue;
      const job = readPerJobFile(path.join(jobsDir, name));
      if (job) {
        byId.set(job.id, job);
      }
    }
  }

  for (const legacyJob of readLegacyJobs(dir)) {
    if (!byId.has(legacyJob.id)) {
      byId.set(legacyJob.id, legacyJob);
    }
  }

  const jobs = Array.from(byId.values());
  jobs.sort((a, b) => {
    const ta = a.created_at || '';
    const tb = b.created_at || '';
    if (ta !== tb) return tb.localeCompare(ta);
    return String(b.id || '').localeCompare(String(a.id || ''));
  });

  return jobs;
}

/**
 * Prune per-job files beyond MAX_JOBS that are in a terminal status.
 * Never deletes artifacts or legacy jobs.json.
 */
function pruneOldJobs(jobsDir) {
  const allJobs = loadAllJobs();
  if (allJobs.length <= MAX_JOBS) {
    return;
  }

  for (const job of allJobs.slice(MAX_JOBS)) {
    if (!TERMINAL_STATUSES.has(job.status)) {
      continue;
    }
    const filePath = getJobFilePath(jobsDir, job.id);
    if (!filePath) continue;
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Ignore ENOENT (legacy-only job or already pruned concurrently)
    }
  }
}

/**
 * Load the merged state object.
 */
export function loadState() {
  return { version: 1, jobs: loadAllJobs() };
}

/**
 * Generate a unique job ID.
 */
export function generateJobId() {
  const dateStr = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const rand = crypto.randomBytes(3).toString('hex');
  return `job-${dateStr}-${rand}`;
}

/**
 * Create and persist a new job record in its own file (<stateDir>/jobs/<id>.json).
 */
export function createJob({
  mode = 'task',
  prompt = '',
  write = false,
  workspaceRoot = process.cwd(),
  model = null,
  effort = null,
  agyMode = null,
  parentJobId = null
}) {
  const { jobsDir } = ensureStateDir();
  const id = generateJobId();
  const nowMs = Math.max(Date.now(), lastCreatedAtMs + 1);
  lastCreatedAtMs = nowMs;
  const now = new Date(nowMs).toISOString();

  const newJob = {
    id,
    mode,
    prompt,
    write: Boolean(write),
    workspace_root: path.resolve(workspaceRoot),
    model: model || null,
    effort: effort || null,
    agy_mode: agyMode || null,
    agy_conversation_id: null,
    parent_job_id: parentJobId || null,
    status: 'PENDING',
    exit_code: null,
    created_at: now,
    finished_at: null,
    duration_ms: null,
    usage: null,
    modified_files: [],
    artifact_file: null,
    error: null
  };

  writeJobFile(jobsDir, newJob);
  try {
    pruneOldJobs(jobsDir);
  } catch {
    // ignore prune failures
  }
  return newJob;
}

/**
 * Update an existing job record, or upsert using seed if missing.
 * Lazily migrates legacy jobs.json entries into per-job files without modifying jobs.json.
 */
export function updateJob(jobId, updates, seed = null) {
  const { jobsDir } = ensureStateDir();
  const existing = getJob(jobId);

  let merged;
  if (existing) {
    merged = { ...existing, ...updates, id: jobId };
  } else if (seed && typeof seed === 'object') {
    merged = { ...seed, ...updates, id: jobId };
  } else {
    merged = { id: jobId, ...updates };
  }

  writeJobFile(jobsDir, merged);
  if (TERMINAL_STATUSES.has(merged.status)) {
    try {
      pruneOldJobs(jobsDir);
    } catch {
      // ignore prune failures
    }
  }
  return merged;
}

/**
 * Retrieve a job by its ID (per-job file takes precedence over legacy jobs.json).
 */
export function getJob(jobId) {
  const dir = getStateDir();
  const jobsDir = path.join(dir, 'jobs');
  const filePath = getJobFilePath(jobsDir, jobId);
  if (filePath) {
    const perJob = readPerJobFile(filePath);
    if (perJob) {
      return perJob;
    }
  }
  return readLegacyJobs(dir).find(j => j.id === jobId) || null;
}

/**
 * Retrieve the latest job matching optional criteria.
 */
export function getLatestJob({ workspaceRoot = null, mustHaveConversation = false } = {}) {
  const jobs = loadAllJobs();
  const normalizedRoot = workspaceRoot ? path.resolve(workspaceRoot) : null;

  return (
    jobs.find(j => {
      if (normalizedRoot && path.resolve(j.workspace_root) !== normalizedRoot) {
        return false;
      }
      if (mustHaveConversation && !j.agy_conversation_id) {
        return false;
      }
      return true;
    }) || null
  );
}

/**
 * List jobs with optional filtering.
 */
export function listJobs({ workspaceRoot = null, limit = 15 } = {}) {
  const jobs = loadAllJobs();
  const normalizedRoot = workspaceRoot ? path.resolve(workspaceRoot) : null;

  let filtered = jobs;
  if (normalizedRoot) {
    filtered = filtered.filter(j => path.resolve(j.workspace_root) === normalizedRoot);
  }

  return filtered.slice(0, limit);
}

/**
 * Resolve session information when resuming.
 * Returns { conversationId: string, parentJobId: string|null }
 */
export function resolveResumeSession(resumeTarget, workspaceRoot = process.cwd()) {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // Case 1: Target is an explicit UUID conversation id
  if (typeof resumeTarget === 'string' && uuidRegex.test(resumeTarget.trim())) {
    const directUuid = resumeTarget.trim();
    const existing = loadAllJobs().find(j => j.agy_conversation_id === directUuid);
    return {
      conversationId: directUuid,
      parentJobId: existing ? existing.id : null
    };
  }

  // Case 2: Target is an explicit Job ID (e.g. job-20261110...)
  if (typeof resumeTarget === 'string' && resumeTarget.trim() && resumeTarget !== 'true') {
    const targetId = resumeTarget.trim();
    const matched = getJob(targetId);
    if (!matched) {
      throw new Error(`Cannot resume: Job '${targetId}' was not found in bridge history.`);
    }
    if (!matched.agy_conversation_id) {
      throw new Error(`Cannot resume: Job '${targetId}' did not establish an Antigravity conversation ID.`);
    }
    return {
      conversationId: matched.agy_conversation_id,
      parentJobId: matched.id
    };
  }

  // Case 3: Auto-resume the latest job in the current workspace
  const latest = getLatestJob({ workspaceRoot, mustHaveConversation: true });
  if (!latest || !latest.agy_conversation_id) {
    throw new Error(
      `Cannot resume: No previous Antigravity session found for workspace '${workspaceRoot}'.`
    );
  }

  return {
    conversationId: latest.agy_conversation_id,
    parentJobId: latest.id
  };
}

/**
 * Save Markdown artifact to disk.
 */
export function saveArtifact(jobId, markdownContent) {
  const { artifactsDir } = ensureStateDir();
  const filePath = path.join(artifactsDir, `${jobId}.md`);
  fs.writeFileSync(filePath, markdownContent, { encoding: 'utf8', mode: 0o600 });
  return filePath;
}
