import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  createJob,
  updateJob,
  resolveResumeSession,
  saveArtifact,
  ensureStateDir,
  getStateDir
} from './state.mjs';
import { formatMarkdownReport } from './render.mjs';

/**
 * Locate the agy binary in PATH or known fallback locations.
 */
export function findAgyBin() {
  if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) {
    return process.env.AGY_BIN;
  }

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, 'agy');
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }

  const fallbackPaths = [
    path.join(os.homedir(), '.local', 'bin', 'agy'),
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'bin', 'agy'),
    '/usr/local/bin/agy',
    '/usr/bin/agy'
  ];

  for (const candidate of fallbackPaths) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }

  return null;
}

/**
 * Get git modified/untracked files relative to directory.
 */
export function getGitStatus(cwd) {
  try {
    const res = spawnSync('git', ['status', '--porcelain'], {
      cwd,
      encoding: 'utf8',
      shell: false
    });
    if (res.status !== 0 || !res.stdout) {
      return [];
    }
    return res.stdout
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => line.slice(3).trim());
  } catch {
    return [];
  }
}

/**
 * Check if directory is inside a git repository.
 */
export function isGitRepo(cwd) {
  try {
    const res = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd,
      encoding: 'utf8',
      shell: false
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Robust JSON parser for Antigravity CLI output.
 * If CLI emits leading progress or log lines, extract the JSON block.
 */
export function parseAgyOutput(rawStdout) {
  if (!rawStdout) return null;
  const trimmed = rawStdout.trim();

  // Try direct parse first
  try {
    return JSON.parse(trimmed);
  } catch {
    // Look for JSON block starting with { and ending with }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
      try {
        const substr = trimmed.slice(firstBrace, lastBrace + 1);
        return JSON.parse(substr);
      } catch {
        // ignore
      }
    }

    // Try line-by-line from bottom to top
    const lines = trimmed.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (line.startsWith('{') && line.endsWith('}')) {
        try {
          return JSON.parse(line);
        } catch {
          // ignore
        }
      }
    }
  }

  return null;
}

/**
 * Execute a task via Antigravity CLI.
 */
export async function executeTask({
  prompt,
  write = false,
  resume = null,
  fresh = false,
  model = null,
  effort = null,
  agyMode = null,
  workspaceRoot = process.cwd(),
  timeoutMs = 0
}) {
  const agyBin = findAgyBin();
  if (!agyBin) {
    throw new Error(
      'Antigravity CLI (agy) binary not found. Please verify agy is installed and available in PATH.'
    );
  }

  if (!prompt || !prompt.trim()) {
    throw new Error('Task prompt cannot be empty.');
  }

  const effectiveWorkspace = path.resolve(workspaceRoot);
  let conversationId = null;
  let parentJobId = null;

  // Resolve session continuity
  if (!fresh && resume != null && resume !== false) {
    try {
      const resolved = resolveResumeSession(resume, effectiveWorkspace);
      conversationId = resolved.conversationId;
      parentJobId = resolved.parentJobId;
    } catch (err) {
      if (resume === true) {
        // If auto-resume was requested but no prior session exists, proceed fresh gracefully
        conversationId = null;
        parentJobId = null;
      } else {
        throw err;
      }
    }
  }

  // Snapshot git state before execution
  const initialGitFiles = isGitRepo(effectiveWorkspace) ? getGitStatus(effectiveWorkspace) : [];

  // Create pending job record
  const job = createJob({
    mode: 'task',
    prompt,
    write,
    workspaceRoot: effectiveWorkspace,
    model,
    effort,
    agyMode
  });

  if (parentJobId) {
    updateJob(job.id, { parent_job_id: parentJobId });
  }

  // Assemble CLI arguments
  const args = [
    '-p', prompt,
    '--output-format', 'json'
  ];

  if (conversationId) {
    args.push('--conversation', conversationId);
  }

  if (write) {
    args.push('--dangerously-skip-permissions');
  }

  if (model) {
    args.push('--model', model);
  }

  if (effort) {
    args.push('--effort', effort);
  }

  if (agyMode) {
    args.push('--mode', agyMode);
  }

  const startTime = Date.now();

  return new Promise((resolve) => {
    let stdoutBuffer = '';
    let stderrBuffer = '';
    let timedOut = false;
    let timer = null;

    const child = spawn(agyBin, args, {
      cwd: effectiveWorkspace,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 5000).unref();
      }, timeoutMs);
    }

    child.stdout.on('data', chunk => {
      stdoutBuffer += chunk.toString('utf8');
    });

    child.stderr.on('data', chunk => {
      stderrBuffer += chunk.toString('utf8');
    });

    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      const durationMs = Date.now() - startTime;

      let exitCode = code ?? (signal ? 1 : 0);
      if (timedOut) {
        exitCode = 124;
      }

      // Snapshot git state after execution
      const currentGitFiles = isGitRepo(effectiveWorkspace) ? getGitStatus(effectiveWorkspace) : [];
      const modifiedFiles = currentGitFiles.filter(f => !initialGitFiles.includes(f));

      const parsedJson = parseAgyOutput(stdoutBuffer);

      let resultText = '';
      let agyConvId = conversationId;
      let status = exitCode === 0 ? 'SUCCESS' : 'FAILED';
      let usage = null;
      let deniedActions = [];

      if (parsedJson) {
        if (parsedJson.response != null) {
          resultText = String(parsedJson.response);
        }
        if (parsedJson.conversation_id) {
          agyConvId = parsedJson.conversation_id;
        }
        if (parsedJson.status) {
          status = parsedJson.status;
        }
        if (parsedJson.usage) {
          usage = parsedJson.usage;
        }
        if (Array.isArray(parsedJson.denied_actions)) {
          deniedActions = parsedJson.denied_actions;
        }
      } else {
        resultText = stdoutBuffer.trim() || stderrBuffer.trim();
      }

      const updatedJob = updateJob(job.id, {
        status,
        exit_code: exitCode,
        agy_conversation_id: agyConvId,
        finished_at: new Date().toISOString(),
        duration_ms: durationMs,
        usage,
        modified_files: modifiedFiles,
        error: exitCode !== 0 ? (stderrBuffer.trim() || `Exit code ${exitCode}`) : null
      });

      const markdownReport = formatMarkdownReport({
        job: updatedJob,
        prompt,
        resultText,
        rawStderr: stderrBuffer,
        exitCode,
        modifiedFiles,
        usage,
        deniedActions,
        durationMs
      });

      const artifactPath = saveArtifact(job.id, markdownReport);
      updateJob(job.id, { artifact_file: artifactPath });

      resolve({
        job: updatedJob,
        markdown: markdownReport,
        rawStdout: stdoutBuffer,
        rawStderr: stderrBuffer,
        exitCode,
        jsonOutput: parsedJson,
        modifiedFiles
      });
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      const durationMs = Date.now() - startTime;

      const updatedJob = updateJob(job.id, {
        status: 'ERROR',
        exit_code: 1,
        finished_at: new Date().toISOString(),
        duration_ms: durationMs,
        error: err.message
      });

      const markdownReport = formatMarkdownReport({
        job: updatedJob,
        prompt,
        resultText: `Failed to spawn Antigravity CLI: ${err.message}`,
        rawStderr: err.stack || '',
        exitCode: 1,
        modifiedFiles: [],
        durationMs
      });

      const artifactPath = saveArtifact(job.id, markdownReport);
      updateJob(job.id, { artifact_file: artifactPath });

      resolve({
        job: updatedJob,
        markdown: markdownReport,
        rawStdout: '',
        rawStderr: err.message,
        exitCode: 1,
        jsonOutput: null,
        modifiedFiles: []
      });
    });
  });
}

/**
 * Check overall setup health.
 */
export function checkSetup() {
  const agyBin = findAgyBin();
  let agyVersion = null;
  const errors = [];

  if (!agyBin) {
    errors.push('Antigravity CLI (agy) binary not found in PATH or standard directories.');
  } else {
    try {
      const res = spawnSync(agyBin, ['--version'], { encoding: 'utf8', timeout: 5000 });
      if (res.status === 0 && res.stdout) {
        agyVersion = res.stdout.trim();
      } else {
        errors.push(`Antigravity CLI failed execution: ${res.stderr || 'Unknown error'}`);
      }
    } catch (err) {
      errors.push(`Failed to invoke agy --version: ${err.message}`);
    }
  }

  const { dir: stateDir } = ensureStateDir();
  try {
    const testFile = path.join(stateDir, '.health_check');
    fs.writeFileSync(testFile, 'ok', 'utf8');
    fs.unlinkSync(testFile);
  } catch (err) {
    errors.push(`State directory '${stateDir}' is not writable: ${err.message}`);
  }

  return {
    agyBin,
    agyVersion,
    stateDir,
    healthy: errors.length === 0,
    errors
  };
}
