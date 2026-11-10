---
description: Dispatch a task to Antigravity CLI (agy) with session tracking and resume support
argument-hint: "<prompt> [--write] [--resume]"
allowed-tools: Bash, Read
---

Execute the user's request using Antigravity CLI via `agy-bridge`.

If `$ARGUMENTS` is empty, ask the user what task they would like Antigravity to perform.

Run the task using the `Bash` tool:
```bash
agy-bridge task $ARGUMENTS
```

Review the returned Markdown execution summary and response:
1. If Antigravity suggested changes and the user wishes to apply them, run with `--write`.
2. To follow up on Antigravity's response while retaining context, use `--resume`.
3. Present the key findings and conclusions directly to the user.
