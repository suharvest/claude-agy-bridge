#!/usr/bin/env bash
set -euo pipefail

echo "=================================================="
echo " 🗑️  Uninstalling claude-agy-bridge"
echo "=================================================="

# 1. Remove binary
TARGET_BIN="${PREFIX:-$HOME/.local}/bin/agy-bridge"
if [[ -L "$TARGET_BIN" || -f "$TARGET_BIN" ]]; then
  rm -f "$TARGET_BIN"
  echo "✅ Removed CLI executable: $TARGET_BIN"
fi

# 2. Remove skills
SKILL_PATHS=(
  "$HOME/.claude/skills/agy-bridge"
  "$HOME/.gemini/antigravity-cli/skills/agy-bridge"
)

for SKILL_PATH in "${SKILL_PATHS[@]}"; do
  if [[ -L "$SKILL_PATH" || -d "$SKILL_PATH" ]]; then
    rm -rf "$SKILL_PATH"
    echo "✅ Removed skill: $SKILL_PATH"
  fi
done

# 3. Remove Claude command and launch guard hook
CLAUDE_CMD="$HOME/.claude/commands/agy.md"
if [[ -L "$CLAUDE_CMD" || -f "$CLAUDE_CMD" ]]; then
  rm -f "$CLAUDE_CMD"
  echo "✅ Removed Claude command: $CLAUDE_CMD"
fi

CLAUDE_HOOK="$HOME/.claude/hooks/agy-launch-guard.mjs"
if [[ -L "$CLAUDE_HOOK" || -f "$CLAUDE_HOOK" ]]; then
  rm -f "$CLAUDE_HOOK"
  echo "✅ Removed Claude hook: $CLAUDE_HOOK"
fi

echo ""
echo "🎉 Uninstallation complete."
