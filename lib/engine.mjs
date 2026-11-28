import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  createJob,
  updateJob,
  generateJobId,
  resolveResumeSession,
  saveArtifact,
  ensureStateDir,
  getStateDir
} from './state.mjs';
import { formatMarkdownReport } from './render.mjs';

const FORCE_KILL_DELAY_MS = 5000;
const GROUP_WAIT_CAP_MS = 6500;
const HANDLED_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];

function signalExitCode(signal) {
  const num = os.constants.signals[signal];
  return typeof num === 'number' ? 128 + num : 143;
}

function killProcessGroup(pid, signal) {
  if (!pid) return;
  try {
    if (process.platform !== 'win32') {
      process.kill(-pid, signal);
    } else {
      process.kill(pid, signal);
    }
  } catch (err) {
    if (err && err.code === 'ESRCH') {
      return;
    }
    try {
      process.kill(pid, signal);
    } catch {
      // ignore ESRCH / fallback failure
    }
  }
}

function findInDirs(dirs, binName) {
  for (const dir of dirs) {
    const candidate = path.join(dir, binName);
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

// On Linux, run agy under `setpriv --pdeathsig TERM` so the kernel sends agy
// SIGTERM if the bridge dies without running its handlers (e.g. SIGKILL).
// setpriv execs agy in place, so child.pid is still agy's pid.
export function resolveSetpriv(env = process.env, platform = process.platform) {
  const raw = env.AGY_BRIDGE_SETPRIV;
  if (raw !== undefined && raw !== '') {
    const trimmed = String(raw).trim();
    if (trimmed) {
      const lower = trimmed.toLowerCase();
      if (lower === 'off' || lower === '0' || lower === 'false') {
        return null;
      }
      try {
        if (fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) {
          return trimmed;
        }
      } catch {
        // ignore
      }
      return null;
    }
  }

  if (platform !== 'linux') {
    return null;
  }

  const pathDirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  return findInDirs(pathDirs, 'setpriv');
}

export function agyCommand(agyBin, args, env = process.env, platform = process.platform) {
  const setprivBin = resolveSetpriv(env, platform);
  return setprivBin
    ? [setprivBin, ['--pdeathsig', 'TERM', '--', agyBin, ...args]]
    : [agyBin, args];
}

function isProcessGroupAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(process.platform !== 'win32' ? -pid : pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

/**
 * Locate the agy binary via AGY_BIN, PATH, or AGY_BRIDGE_SEARCH_PATH.
 */
export function findAgyBin(env = process.env) {
  if (env.AGY_BIN) {
    try {
      if (fs.existsSync(env.AGY_BIN) && fs.statSync(env.AGY_BIN).isFile()) {
        return env.AGY_BIN;
      }
    } catch {
      // ignore
    }
  }

  const pathDirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  const fromPath = findInDirs(pathDirs, 'agy');
  if (fromPath) {
    return fromPath;
  }

  const searchDirs = env.AGY_BRIDGE_SEARCH_PATH
    ? env.AGY_BRIDGE_SEARCH_PATH.split(path.delimiter).filter(Boolean)
    : [
        path.join(os.homedir(), '.local', 'bin'),
        '/usr/local/bin',
        '/usr/bin'
      ];

  return findInDirs(searchDirs, 'agy');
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

  // Create pending job record (parent_job_id written directly; fall back to in-memory job on state write failure)
  let job;
  try {
    job = createJob({
      mode: 'task',
      prompt,
      write,
      workspaceRoot: effectiveWorkspace,
      model,
      effort,
      agyMode,
      parentJobId
    });
  } catch (err) {
    process.stderr.write(`agy-bridge: warning: failed to create job state: ${err.message}\n`);
    job = {
      id: generateJobId(),
      mode: 'task',
      prompt,
      write: Boolean(write),
      workspace_root: effectiveWorkspace,
      model: model || null,
      effort: effort || null,
      agy_mode: agyMode || null,
      agy_conversation_id: null,
      parent_job_id: parentJobId || null,
      status: 'PENDING',
      exit_code: null,
      created_at: new Date().toISOString(),
      finished_at: null,
      duration_ms: null,
      usage: null,
      modified_files: [],
      artifact_file: null,
      error: null
    };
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
    let timer = null;
    let forceKillTimer = null;
    let groupWaitTimer = null;
    let stopReason = null; // 'signal' | 'timeout' | null
    let stopSignal = null;
    let stopStartedAt = 0;
    let finished = false;
    const signalHandlers = [];

    const cleanupTimersAndSignals = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      if (groupWaitTimer) {
        clearInterval(groupWaitTimer);
        groupWaitTimer = null;
      }
      for (const [sig, handler] of signalHandlers) {
        process.off(sig, handler);
      }
      signalHandlers.length = 0;
    };

    const finishOnce = (outcome) => {
      if (finished) return;
      finished = true;

      cleanupTimersAndSignals();

      const durationMs = Date.now() - startTime;
      const finishedAt = new Date().toISOString();

      let exitCode;
      let status;
      let resultText = '';
      let agyConvId = conversationId;
      let usage = null;
      let deniedActions = [];
      let modifiedFiles = [];
      let parsedJson = null;
      let rawStdout = stdoutBuffer;
      let rawStderr = stderrBuffer;
      let errorMsg = null;

      if (outcome.type === 'error') {
        const err = outcome.err;
        exitCode = 1;
        status = 'ERROR';
        resultText = `Failed to spawn Antigravity CLI: ${err.message}`;
        rawStdout = '';
        rawStderr = err.stack || err.message || '';
        errorMsg = err.message;
      } else {
        const currentGitFiles = isGitRepo(effectiveWorkspace) ? getGitStatus(effectiveWorkspace) : [];
        modifiedFiles = currentGitFiles.filter(f => !initialGitFiles.includes(f));

        parsedJson = parseAgyOutput(stdoutBuffer);

        if (stopReason === 'signal') {
          exitCode = signalExitCode(stopSignal);
          status = 'KILLED';
        } else if (stopReason === 'timeout') {
          exitCode = 124;
          status = 'TIMEOUT';
        } else {
          exitCode = outcome.code ?? (outcome.signal ? signalExitCode(outcome.signal) : 0);
          status = exitCode === 0 ? 'SUCCESS' : 'FAILED';
        }

        if (parsedJson) {
          if (parsedJson.response != null) {
            resultText = String(parsedJson.response);
          }
          if (parsedJson.conversation_id) {
            agyConvId = parsedJson.conversation_id;
          }
          if (parsedJson.status && !stopReason) {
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

        if (!resultText) {
          if (stopReason === 'signal') {
            resultText = `Task terminated by ${stopSignal}`;
          } else if (stopReason === 'timeout') {
            resultText = `Task timed out after ${timeoutMs}ms`;
          }
        }

        if (stopReason === 'signal') {
          errorMsg = stderrBuffer.trim() || `Terminated by ${stopSignal}`;
        } else if (stopReason === 'timeout') {
          errorMsg = stderrBuffer.trim() || `Timed out after ${timeoutMs}ms`;
        } else {
          errorMsg = exitCode !== 0 ? (stderrBuffer.trim() || `Exit code ${exitCode}`) : null;
        }
      }

      const jobPatch = {
        status,
        exit_code: exitCode,
        agy_conversation_id: agyConvId,
        finished_at: finishedAt,
        duration_ms: durationMs,
        usage,
        modified_files: modifiedFiles,
        error: errorMsg
      };

      const finalJob = { ...job, ...jobPatch };

      // 1. Render markdown from in-memory job (independent of state store)
      const markdownReport = formatMarkdownReport({
        job: finalJob,
        prompt,
        resultText,
        rawStderr,
        exitCode,
        modifiedFiles,
        usage,
        deniedActions,
        durationMs
      });

      // 2. Best-effort artifact write
      let artifactPath = null;
      try {
        artifactPath = saveArtifact(finalJob.id, markdownReport);
        finalJob.artifact_file = artifactPath;
      } catch (err) {
        process.stderr.write(`agy-bridge: warning: failed to save artifact for ${finalJob.id}: ${err.message}\n`);
      }

      // 3. Best-effort state update (pass full in-memory job snapshot as upsert seed)
      const statePatch = artifactPath ? { ...jobPatch, artifact_file: artifactPath } : jobPatch;
      try {
        updateJob(finalJob.id, statePatch, finalJob);
      } catch (err) {
        process.stderr.write(`agy-bridge: warning: failed to update job state for ${finalJob.id}: ${err.message}\n`);
      }

      resolve({
        job: finalJob,
        markdown: markdownReport,
        rawStdout,
        rawStderr: outcome.type === 'error' ? outcome.err.message : stderrBuffer,
        exitCode,
        jsonOutput: parsedJson,
        modifiedFiles
      });
    };

    const [cmd, cmdArgs] = agyCommand(agyBin, args);
    const child = spawn(cmd, cmdArgs, {
      cwd: effectiveWorkspace,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32'
    });

    const stop = (killSignal, reason, receivedSignal = null) => {
      if (finished || stopReason) return;
      stopReason = reason;
      stopSignal = receivedSignal || killSignal;
      stopStartedAt = Date.now();

      if (timer) {
        clearTimeout(timer);
        timer = null;
      }

      if (!child.pid) {
        finishOnce({ type: 'close', code: null, signal: stopSignal });
        return;
      }

      killProcessGroup(child.pid, killSignal);

      forceKillTimer = setTimeout(() => {
        forceKillTimer = null;
        if (child.pid && isProcessGroupAlive(child.pid)) {
          killProcessGroup(child.pid, 'SIGKILL');
        }
      }, FORCE_KILL_DELAY_MS);
    };

    for (const sig of HANDLED_SIGNALS) {
      const handler = () => stop(sig, 'signal', sig);
      signalHandlers.push([sig, handler]);
      process.on(sig, handler);
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        stop('SIGTERM', 'timeout');
      }, timeoutMs);
    }

    child.stdout.on('data', chunk => {
      stdoutBuffer += chunk.toString('utf8');
    });

    child.stderr.on('data', chunk => {
      stderrBuffer += chunk.toString('utf8');
    });

    child.on('exit', () => {
      if (!stopReason && child.pid && isProcessGroupAlive(child.pid)) {
        killProcessGroup(child.pid, 'SIGTERM');
      }
    });

    child.on('close', (code, signal) => {
      if (!stopReason) {
        if (child.pid && isProcessGroupAlive(child.pid)) {
          killProcessGroup(child.pid, 'SIGTERM');
        }
        finishOnce({ type: 'close', code, signal });
        return;
      }

      if (!child.pid || !isProcessGroupAlive(child.pid)) {
        finishOnce({ type: 'close', code, signal });
        return;
      }

      if (!groupWaitTimer) {
        groupWaitTimer = setInterval(() => {
          const elapsed = Date.now() - stopStartedAt;
          if (!isProcessGroupAlive(child.pid) || elapsed >= GROUP_WAIT_CAP_MS) {
            finishOnce({ type: 'close', code, signal });
          }
        }, 50);
      }
    });

    child.on('error', (err) => {
      finishOnce({ type: 'error', err });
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
