#!/usr/bin/env bash
set -euo pipefail

echo "=================================================="
echo " 🗑️  Uninstalling claude-agy-bridge"
echo "=================================================="

CLAUDE_HOME="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"

# 1. Remove binary
if [[ -n "${AGY_BRIDGE_BIN_DIR:-}" ]]; then
  TARGET_BIN_DIR="$AGY_BRIDGE_BIN_DIR"
elif [[ -n "${PREFIX:-}" ]]; then
  TARGET_BIN_DIR="$PREFIX/bin"
else
  TARGET_BIN_DIR="$HOME/.local/bin"
fi

TARGET_BIN="$TARGET_BIN_DIR/agy-bridge"
if [[ -L "$TARGET_BIN" || -f "$TARGET_BIN" ]]; then
  rm -f "$TARGET_BIN"
  echo "✅ Removed CLI executable: $TARGET_BIN"
fi

# 2. Remove skills
SKILL_DIRS_RAW="${AGY_BRIDGE_SKILL_DIRS:-$CLAUDE_HOME/skills}"
SKILL_TARGET_BASES=()
IFS=':' read -r -a SKILL_TARGET_BASES <<< "$SKILL_DIRS_RAW"

for SKILL_BASE in ${SKILL_TARGET_BASES[@]+"${SKILL_TARGET_BASES[@]}"}; do
  [[ -z "$SKILL_BASE" ]] && continue
  SKILL_PATH="$SKILL_BASE/agy-bridge"
  if [[ -L "$SKILL_PATH" || -d "$SKILL_PATH" ]]; then
    rm -rf "$SKILL_PATH"
    echo "✅ Removed skill: $SKILL_PATH"
  fi
done

# 3. Remove Claude command and launch guard hook
CLAUDE_CMD="$CLAUDE_HOME/commands/agy.md"
if [[ -L "$CLAUDE_CMD" || -f "$CLAUDE_CMD" ]]; then
  rm -f "$CLAUDE_CMD"
  echo "✅ Removed Claude command: $CLAUDE_CMD"
fi

CLAUDE_HOOK="$CLAUDE_HOME/hooks/agy-launch-guard.mjs"
if [[ -L "$CLAUDE_HOOK" || -f "$CLAUDE_HOOK" ]]; then
  rm -f "$CLAUDE_HOOK"
  echo "✅ Removed Claude hook: $CLAUDE_HOOK"
fi

echo ""
echo "🎉 Uninstallation complete."
