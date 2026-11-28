# claude-agy-bridge

Safe, observable bridge to invoke **Antigravity CLI (`agy`)** from **Claude Code** and other agent workflows with session tracking, resume capabilities, and workspace modification auditing.

---

## 🌟 Overview

In agentic collaboration workflows, **Antigravity (Google DeepMind)** and **Claude Code (Anthropic)** offer complementary strengths:
- `agy-claude-bridge` allows Antigravity agents to dispatch tasks to Claude Code.
- **`claude-agy-bridge`** provides the reverse bridge: allowing **Claude Code** (and developers) to dispatch tasks to Antigravity, retaining conversational memory (`--resume`), auditing modified files via git status, and enforcing safe read-only execution by default.

---

## 🚀 Key Features

1. **Dual-Agent Synergy**: Call Antigravity from Claude Code as a specialized reasoning or implementation sub-engine.
2. **Session Continuity & Resume (`--resume`)**: Retain full context across multi-turn exchanges via Antigravity's `--conversation` engine. Auto-resumes the most recent session or targets a specific `job-id`.
3. **Safe Execution by Default**: Default invocations run in safe read-only mode. Workspace modifications or terminal executions require explicit opt-in via `--write` (`--dangerously-skip-permissions`).
4. **Git Diff & File Auditing**: Tracks all workspace file changes across turns.
5. **Claude Code Slash Command (`/agy`)**: Native integration with Claude Code command palette via `~/.claude/commands/agy.md`.
6. **Zero Dependencies**: Pure Node.js standard library implementation (Node 18+).

---

## 📦 Installation

Run the installation script to link the CLI and skills:

```bash
cd claude-agy-bridge
./install.sh
```

This will automatically:
- Link the executable `agy-bridge` into `~/.local/bin/agy-bridge`
- Link the Claude Code skill into `~/.claude/skills/agy-bridge`
- Register the `/agy` slash command in `~/.claude/commands/agy.md`
- Link the PreToolUse launch guard hook into `~/.claude/hooks/agy-launch-guard.mjs`

Verify the installation:
```bash
agy-bridge setup
```

---

## ⚙️ Configuration

All runtime and installer paths can be overridden with environment variables:

| Variable | Description | Default |
| --- | --- | --- |
| `AGY_BIN` | Explicit path to the `agy` binary (checked before `PATH` and `AGY_BRIDGE_SEARCH_PATH`) | Unset |
| `AGY_BRIDGE_SEARCH_PATH` | `path.delimiter`-separated (`:` on Unix, `;` on Windows) fallback directories searched for `agy` when not found via `AGY_BIN` or `PATH` | `~/.local/bin:/usr/local/bin:/usr/bin` |
| `AGY_BRIDGE_SETPRIV` | Controls Linux `setpriv --pdeathsig TERM` wrapping: set to `off`/`0`/`false` to disable, or a file path to use that binary if it exists; when unset, searches `PATH` for `setpriv` on Linux only | `setpriv` in `PATH` (Linux only) |
| `CLAUDE_AGY_STATE_DIR` | Directory for persisted job records (`jobs/`) and Markdown artifacts (`artifacts/`) | `${XDG_CONFIG_HOME:-~/.config}/claude-agy-bridge` |
| `CLAUDE_CONFIG_DIR` | Base Claude Code config directory used by `install.sh` and `uninstall.sh` for `commands/`, `hooks/`, and default `skills/` | `~/.claude` |
| `AGY_BRIDGE_SKILL_DIRS` | Colon-separated list of skill target directories for `install.sh` and `uninstall.sh` | `$CLAUDE_CONFIG_DIR/skills` (`~/.claude/skills`) |
| `AGY_BRIDGE_BIN_DIR` / `PREFIX` | Target directory for the `agy-bridge` symlink (`AGY_BRIDGE_BIN_DIR` takes precedence; otherwise `$PREFIX/bin` when `PREFIX` is set) | `~/.local/bin` |

Example: install the skill into multiple directories (e.g., Claude Code and Antigravity CLI):
```bash
AGY_BRIDGE_SKILL_DIRS="$HOME/.claude/skills:$HOME/.gemini/antigravity-cli/skills" ./install.sh
```
Pass the same environment variables to `./uninstall.sh` when removing custom-location links.

---

## 💻 CLI Usage

### 1. Read-Only Codebase Analysis (Default)
Safe inspection without modifying workspace files:
```bash
agy-bridge task "Analyze src/auth/token.ts and inspect expiration renewal edge cases"
```

### 2. Implementation with Disk Modifications (`--write`)
Allows Antigravity to create or modify files:
```bash
agy-bridge task "Implement a robust token refresh mechanism in src/auth/token.ts" --write
```

### 3. Resuming a Session (`--resume`)
Iterate on previous output without losing context:
```bash
# Auto-resume the latest session in the current workspace
agy-bridge task "Add comprehensive unit tests for the token refresh logic" --resume --write

# Or resume a specific Job ID
agy-bridge task "Can you explain why you chose this backoff strategy?" --resume job-20261110214000-a1b
```

### 4. Specifying Model & Effort
```bash
agy-bridge task "Solve complex graph topological ordering" \
  --model gemini-4-argon-high \
  --effort high
```

### 5. Inspecting Past Jobs
```bash
# Check status of the latest job
agy-bridge status

# List recent jobs
agy-bridge list

# View the full markdown report of a job
agy-bridge result job-20261110214000-a1b
```

### 6. Stopping a Running Task
To stop a running `agy-bridge task` cleanly, send `SIGTERM` to the `agy-bridge` process (or `kill -TERM -<pgid>`):
```bash
kill -TERM <bridge-pid>
# or kill the entire process group
kill -TERM -<pgid>
```
`agy-bridge` forwards `SIGTERM` / `SIGINT` / `SIGHUP` to the dedicated `agy` process group (escalating to `SIGKILL` after 5 seconds if any child remains), marks the job `KILLED`, writes the artifact, and exits with `128 + signal`. Do **not** use `SIGKILL` (`kill -9`) on `agy-bridge`, otherwise the `agy` process group (including MCP servers or child processes) will become orphaned.

---

## 🤖 Using in Claude Code

### Method 1: Claude Code Skill (`agy-bridge`)
Claude Code will automatically discover and invoke the `agy-bridge` skill whenever complex reasoning or Antigravity delegation is needed:

> *"Use Antigravity to analyze our database connection pooling and optimize it."*

Claude executes:
```bash
agy-bridge task "Analyze db/pool.py connection lifecycle"
```

### Method 2: Claude Code Slash Command (`/agy`)
You can directly type in Claude Code chat:
```text
/agy Analyze src/core/engine.cpp memory layout
```
or
```text
/agy --resume --write Now add SIMD optimizations
```

### Launch Guard Hook (`PreToolUse`)
When invoking `agy-bridge task` from Claude Code, launching it in a foreground Bash call (or backgrounding with shell `&`) causes Claude Code to lose task-completion notifications. `hooks/agy-launch-guard.mjs` is a `PreToolUse` hook that denies `Bash` calls invoking `agy-bridge task` unless `run_in_background: true` is set.

Add the hook to `~/.claude/settings.json` (after running `./install.sh`, which links `~/.claude/hooks/agy-launch-guard.mjs`):
```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node ~/.claude/hooks/agy-launch-guard.mjs"
          }
        ]
      }
    ]
  }
}
```
Read-only subcommands such as `agy-bridge status` and `agy-bridge list`, non-Bash tools, and strings inside quotes or `grep`/`echo` arguments are allowed through untouched.

---

## 🛠️ Uninstallation

To remove the links:
```bash
./uninstall.sh
```

---

## 📄 License

MIT
