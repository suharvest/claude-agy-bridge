#!/usr/bin/env node

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DENY_REASON =
  'agy-bridge task 必须用 run_in_background: true 启动，命令末尾不要加 &；多个任务在同一条消息里发多个 Bash 调用，或写成 a & b & wait。否则任务完成时主线程收不到通知。';

const DENY_PAYLOAD = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: DENY_REASON
  }
});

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
  return kept.join('\n').replace(QUOTED_RE, '""');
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
export function evaluateHookInput(payload) {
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
