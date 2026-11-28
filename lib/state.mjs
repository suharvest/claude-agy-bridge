import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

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
 * Ensure state directory and artifacts directory exist.
 */
export function ensureStateDir() {
  const dir = getStateDir();
  const artifactsDir = path.join(dir, 'artifacts');
  if (!fs.existsSync(artifactsDir)) {
    fs.mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
  }
  return { dir, artifactsDir };
}

/**
 * Load the state object from jobs.json.
 */
export function loadState() {
  const { dir } = ensureStateDir();
  const jobsFile = path.join(dir, 'jobs.json');

  if (!fs.existsSync(jobsFile)) {
    return { version: 1, jobs: [] };
  }

  try {
    const raw = fs.readFileSync(jobsFile, 'utf8');
    if (!raw.trim()) {
      return { version: 1, jobs: [] };
    }
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.jobs)) {
      return { version: 1, jobs: [] };
    }
    return parsed;
  } catch {
    try {
      const backupPath = path.join(dir, `jobs.json.corrupt.${Date.now()}`);
      fs.copyFileSync(jobsFile, backupPath);
    } catch {
      // ignore backup copy error
    }
    return { version: 1, jobs: [] };
  }
}

/**
 * Atomically save the state object to jobs.json.
 */
export function saveState(state) {
  const { dir } = ensureStateDir();
  const jobsFile = path.join(dir, 'jobs.json');
  const tempFile = path.join(
    dir,
    `.jobs.json.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );

  const payload = JSON.stringify(state, null, 2) + '\n';
  fs.writeFileSync(tempFile, payload, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tempFile, jobsFile);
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
 * Create and persist a new job record.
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
  const state = loadState();
  const id = generateJobId();
  const now = new Date().toISOString();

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

  state.jobs.unshift(newJob);
  // Keep last 200 jobs
  if (state.jobs.length > 200) {
    state.jobs = state.jobs.slice(0, 200);
  }

  saveState(state);
  return newJob;
}

/**
 * Update an existing job record.
 */
export function updateJob(jobId, updates) {
  const state = loadState();
  const job = state.jobs.find(j => j.id === jobId);
  if (!job) {
    throw new Error(`Job not found: ${jobId}`);
  }

  Object.assign(job, updates);
  saveState(state);
  return job;
}

/**
 * Retrieve a job by its ID.
 */
export function getJob(jobId) {
  const state = loadState();
  return state.jobs.find(j => j.id === jobId) || null;
}

/**
 * Retrieve the latest job matching optional criteria.
 */
export function getLatestJob({ workspaceRoot = null, mustHaveConversation = false } = {}) {
  const state = loadState();
  const normalizedRoot = workspaceRoot ? path.resolve(workspaceRoot) : null;

  return (
    state.jobs.find(j => {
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
  const state = loadState();
  const normalizedRoot = workspaceRoot ? path.resolve(workspaceRoot) : null;

  let filtered = state.jobs;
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
    const existing = loadState().jobs.find(j => j.agy_conversation_id === directUuid);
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
