#!/usr/bin/env node

import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DENY_REASON =
  'agy-bridge task 必须用 run_in_background: true 启动，命令末尾不要加 &；多个任务在同一条消息里发多个 Bash 调用，或写成 a & b & wait。否则任务完成时主线程收不到通知。';

export const KILL_DENY_REASON =
  '不要对 agy / agy-bridge 发 SIGKILL（-9 / -KILL）：bridge 来不及记录状态、也来不及清理 agy 的进程组。停止后台启动的任务用 TaskStop <任务 id>；否则用 kill -TERM <bridge pid>（或 kill -TERM -<pgid>），bridge 会转发信号并在 5 秒内收尾。';

const denyPayload = reason => JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: reason
  }
});
const DENY_PAYLOAD = denyPayload(DENY_REASON);
const KILL_DENY_PAYLOAD = denyPayload(KILL_DENY_REASON);

// Strip single- and double-quoted strings so occurrences inside quotes do not match.
const QUOTED_RE = /'[^']*'|"(?:\\.|[^"\\])*"/g;

// Allowed command wrappers between a command boundary and agy-bridge.
const WRAPPER_TOKEN = [
  'nohup',
  'setsid(?:\\s+-[A-Za-z]+)*',
  'env(?:\\s+(?:-[A-Za-z]+|[A-Za-z_][A-Za-z0-9_]*=\\S*))*',
  'timeout(?:\\s+(?:--[A-Za-z-]+(?:=\\S+)?|-[A-Za-z](?:\\s+\\S+)?))*\\s+\\d+(?:\\.\\d+)?[smhd]?',
  '[A-Za-z_][A-Za-z0-9_]*=\\S*'
].join('|');

// Command position: start of string/line or after ; | && || & ( $( `
const AGY_TASK_CMD_RE = new RegExp(
  `(?:^|[\\r\\n;|&(\`]|\\$\\()\\s*(?:(?:${WRAPPER_TOKEN})\\s+)*(?:[^\\s;|&()\`'"]*\\/)?agy-bridge\\s+task(?=$|[\\s;|&)\`])`
);

/**
 * Determine whether a shell command invokes `agy-bridge task` in command position.
 */
export function isAgyBridgeTaskCommand(command) {
  if (typeof command !== 'string' || !command.trim()) {
    return false;
  }
  return AGY_TASK_CMD_RE.test(shellCode(command));
}

const HEREDOC_START_RE = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/;

/**
 * Keep only the parts of a command the shell executes: drop heredoc bodies
 * (data written to files, often task briefs that mention agy-bridge) and
 * quoted strings.
 */
function shellCode(command) {
  return stripHeredocs(command).replace(QUOTED_RE, '""');
}

function stripHeredocs(command) {
  const kept = [];
  let terminator = null;
  for (const line of command.split('\n')) {
    if (terminator !== null) {
      if (line.replace(/^\t+/, '') === terminator) terminator = null;
      continue;
    }
    kept.push(line);
    const m = line.match(HEREDOC_START_RE);
    if (m) terminator = m[2];
  }
  return kept.join('\n');
}

const AGY_TEXT_RE = /agy/i;
// A kill/pkill/killall invocation and its arguments up to the next command separator.
const KILL_SEGMENT_RE = /(?:^|[\s;&|(`])(?:kill|pkill|killall)\s+([^;&|\n`)]*)/g;
const SIGKILL_SPEC_RE = /(?:^|\s)(?:-9|-KILL|-SIGKILL|-s\s+(?:9|KILL|SIGKILL)|--signal[=\s]+(?:9|KILL|SIGKILL))(?=\s|$)/i;

// `-ww`: without a tty ps truncates args to 80 columns, which hides "agy"
// in long command lines (e.g. the bash wrapper of a background task).
function psOutput(args) {
  const res = spawnSync('ps', ['-ww', ...args], { encoding: 'utf8', timeout: 2000 });
  return res.status === 0 ? res.stdout : '';
}

const defaultLookup = {
  pid: pid => psOutput(['-o', 'args=', '-p', String(pid)]),
  group: pgid => psOutput(['-eo', 'pgid=,args='])
    .split('\n')
    .filter(line => line.trim().split(/\s+/)[0] === String(pgid))
    .join('\n')
};

/**
 * True when the command sends SIGKILL to agy or agy-bridge: the target is
 * named in the command, or a numeric pid / -pgid resolves to an agy process,
 * or the kill takes targets from a pipeline that mentions agy (xargs kill -9).
 */
export function sigkillsAgy(command, lookup = defaultLookup) {
  if (typeof command !== 'string') return false;
  const code = stripHeredocs(command);
  for (const m of code.matchAll(KILL_SEGMENT_RE)) {
    const args = m[1];
    if (!SIGKILL_SPEC_RE.test(args)) continue;
    const targets = args.replace(SIGKILL_SPEC_RE, ' ');
    if (AGY_TEXT_RE.test(targets)) return true;
    const ids = (targets.match(/(?:^|\s)-?\d+(?=\s|$)/g) || []).map(t => Number(t.trim()));
    if (ids.some(n => AGY_TEXT_RE.test(n < 0 ? lookup.group(-n) : lookup.pid(n)))) return true;
    if (ids.length === 0 && AGY_TEXT_RE.test(code)) return true;
  }
  return false;
}

// A lone `&` (not `&&`, `>&`, `&>`, `<&`, `|&`) backgrounds a job.
const BACKGROUND_AMP_RE = /(?<![&><|])&(?![&>])/;

/**
 * True when the command detaches a job with `&` and never waits for it:
 * the shell exits at once and the harness reports completion too early.
 */
export function detachesWithoutWait(command) {
  const unquoted = shellCode(command);
  return BACKGROUND_AMP_RE.test(unquoted) && !/(?:^|[\s;&|(])wait\b/.test(unquoted);
}

/**
 * Evaluate parsed PreToolUse JSON payload.
 * Returns the JSON string to write to stdout when denying, or null to allow.
 */
export function evaluateHookInput(payload, lookup = defaultLookup) {
  if (!payload || typeof payload !== 'object') {
    return null;
  }
  if (payload.tool_name !== 'Bash') {
    return null;
  }
  const toolInput = payload.tool_input;
  if (!toolInput || typeof toolInput !== 'object') {
    return null;
  }
  if (sigkillsAgy(toolInput.command, lookup)) {
    return KILL_DENY_PAYLOAD;
  }
  if (!isAgyBridgeTaskCommand(toolInput.command)) {
    return null;
  }
  if (toolInput.run_in_background === true && !detachesWithoutWait(toolInput.command)) {
    return null;
  }
  return DENY_PAYLOAD;
}

function readAllStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

async function main() {
  try {
    const raw = await readAllStdin();
    if (!raw || !raw.trim()) {
      return;
    }
    const payload = JSON.parse(raw);
    const out = evaluateHookInput(payload);
    if (out) {
      process.stdout.write(`${out}\n`);
    }
  } catch {
    // Allow on any parse or I/O failure.
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  main().finally(() => {
    process.exitCode = 0;
  });
}
