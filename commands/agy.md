---
description: Dispatch a task to Antigravity CLI (agy) with session tracking and resume support
argument-hint: "<prompt> [--write] [--resume]"
allowed-tools: Bash, Read
---

Execute the user's request using Antigravity CLI via `agy-bridge`.

If `$ARGUMENTS` is empty, ask the user what task they would like Antigravity to perform.

Run the task with the `Bash` tool and `run_in_background: true`, writing the report to a log file (no trailing `&`; the launch guard hook denies foreground or detached launches):
```bash
agy-bridge task $ARGUMENTS > <scratch-dir>/agy-<short-name>.log 2>&1
```

You are notified when it exits; then read the log. To stop a running task, use TaskStop with its task id (it sends SIGTERM; never `kill -9` agy or agy-bridge).

Review the returned Markdown execution summary and response:
1. If Antigravity suggested changes and the user wishes to apply them, run with `--write`.
2. To follow up on Antigravity's response while retaining context, use `--resume`.
3. Present the key findings and conclusions directly to the user.
