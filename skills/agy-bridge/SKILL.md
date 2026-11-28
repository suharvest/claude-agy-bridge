---
name: agy-bridge
description: Dispatch complex reasoning, multi-repo codebase research, algorithmic verification, and full-stack implementation to Antigravity (agy) CLI with session tracking, resume support, and git diff auditing.
tools:
  - run_command
  - Bash
---

# Antigravity Bridge Skill (agy-bridge)

The `agy-bridge` skill allows Claude Code CLI (`claude`) and other agents to invoke Antigravity CLI (`agy`) as an advanced reasoning and agentic execution engine with automatic session tracking, resume capabilities, and workspace modification auditing.

## When to Use agy-bridge

Use this skill when:
1. **Ultra-Long Context & Deep Codebase Reasoning**: Analyzing large repositories, understanding massive multi-file dependencies, or performing cross-cutting architectural reviews where Gemini/Antigravity's massive context window excels.
2. **Second-Opinion Logic & Algorithmic Audit**: Getting an independent review or algorithmic solution from Antigravity to double-check complex logic, race conditions, or numerical computations.
3. **Delegated Implementation (`--write`)**: Handing off implementation tasks to Antigravity to modify files directly in the workspace.
4. **Resuming Multi-turn Context (`--resume`)**: Continuing a multi-turn conversation with Antigravity without losing prior reasoning or repeating background context.

Do **NOT** use when:
- Performing simple single-line file edits that can be done directly with standard file tools.
- Simple bash commands or directory checks.

---

## Safety & Execution Rules

- **Default Read-Only Safety**: By default, `agy-bridge task` runs in read-only safe mode. Antigravity can inspect files and suggest architecture, but cannot modify disk or execute destructive commands.
- **Opt-in Write (`--write`)**: When code implementation or modifications are needed, pass `--write`. This enables `--dangerously-skip-permissions` on Antigravity.
- **Launch in the background (Claude Code)**: Run `agy-bridge task ... > <log> 2>&1` with `run_in_background: true` and no trailing `&` (several tasks: one Bash call each, or `a & b & wait`). Otherwise the harness is not notified when the task ends; the launch guard hook denies such calls.
- **Stopping a task**: Use TaskStop on its task id, or `kill -TERM <bridge pid>`. Never send SIGKILL (`-9`) to agy or agy-bridge.
- **Session Continuity (`--resume`)**: Always use `--resume` for iterative follow-ups on the same topic to reuse the previous session context and preserve conversational memory.

---

## Command Patterns

All commands can be executed via the `Bash` or `run_command` tool.

### 1. Read-Only Code Analysis & Architecture (Default)
When you need Antigravity to analyze code or architecture without modifying files:
```bash
agy-bridge task "Analyze src/core/state_machine.py and verify transition safety across concurrent states"
```

### 2. Implementation Task (`--write`)
When you want Antigravity to apply code changes directly to the workspace:
```bash
agy-bridge task "Implement thread-safe event queue in src/core/queue.py and add unit tests" --write
```

To specify a model or reasoning effort:
```bash
agy-bridge task "Solve graph topological cycle detection" --model gemini-4-argon-high --effort high
```

### 3. Resuming a Previous Session (`--resume`)
To continue discussion from a previous task without repeating context:
```bash
# Resume latest session in the current workspace:
agy-bridge task "Now add benchmark tests for the queue implementation" --resume --write

# Or resume a specific job ID:
agy-bridge task "Explain why you used a spinlock instead of a mutex" --resume job-20261110141000-abc
```

### 4. Inspecting Jobs & History
```bash
# Check status of the latest job
agy-bridge status

# List recent jobs
agy-bridge list

# View full artifact output of a job
agy-bridge result job-20261110141000-abc
```

---

## Output Structure

`agy-bridge` outputs structured Markdown with:
- **🛡️ Antigravity Bridge Execution Summary**: Status, Job ID, Conversation ID, Model, Mode, Duration, and Token Usage.
- **📋 Antigravity Response**: Comprehensive analysis, findings, or code changes.
- **🔒 Protected Actions**: Lists any write/run actions that were intercepted if `--write` was omitted.
- **📝 Modified Files**: Clear listing of workspace files changed (or confirmation that no files were modified).
- **🚀 Next Steps**: Ready-to-copy commands for follow-up or verification with `--resume`.
