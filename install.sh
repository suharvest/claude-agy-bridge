#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_SOURCE="$SCRIPT_DIR/bin/agy-bridge"
SKILL_SOURCE="$SCRIPT_DIR/skills/agy-bridge"
CMD_SOURCE="$SCRIPT_DIR/commands/agy.md"
HOOK_SOURCE="$SCRIPT_DIR/hooks/agy-launch-guard.mjs"

CLAUDE_HOME="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"

echo "=================================================="
echo " 🛡️  Installing claude-agy-bridge"
echo "=================================================="

# Ensure executable scripts have +x
chmod +x "$BIN_SOURCE" "$HOOK_SOURCE"

# 1. Determine target binary directory
if [[ -n "${AGY_BRIDGE_BIN_DIR:-}" ]]; then
  TARGET_BIN_DIR="$AGY_BRIDGE_BIN_DIR"
elif [[ -n "${PREFIX:-}" ]]; then
  TARGET_BIN_DIR="$PREFIX/bin"
else
  TARGET_BIN_DIR="$HOME/.local/bin"
fi
mkdir -p "$TARGET_BIN_DIR"

TARGET_BIN="$TARGET_BIN_DIR/agy-bridge"

# Create symlink for binary
if [[ -L "$TARGET_BIN" || -f "$TARGET_BIN" ]]; then
  rm -f "$TARGET_BIN"
fi
ln -s "$BIN_SOURCE" "$TARGET_BIN"
echo "✅ Linked CLI executable: $TARGET_BIN -> $BIN_SOURCE"

# Verify PATH
if [[ ":$PATH:" != *":$TARGET_BIN_DIR:"* ]]; then
  echo "⚠️  Notice: $TARGET_BIN_DIR is not currently in your PATH."
  echo "   Add it with: export PATH=\"$TARGET_BIN_DIR:\$PATH\""
fi

# 2. Link skills into configured directories (default: $CLAUDE_HOME/skills)
SKILL_DIRS_RAW="${AGY_BRIDGE_SKILL_DIRS:-$CLAUDE_HOME/skills}"
SKILL_TARGET_BASES=()
IFS=':' read -r -a SKILL_TARGET_BASES <<< "$SKILL_DIRS_RAW"

for SKILL_BASE in ${SKILL_TARGET_BASES[@]+"${SKILL_TARGET_BASES[@]}"}; do
  [[ -z "$SKILL_BASE" ]] && continue
  mkdir -p "$SKILL_BASE"
  TARGET_SKILL="$SKILL_BASE/agy-bridge"
  if [[ -L "$TARGET_SKILL" || -d "$TARGET_SKILL" ]]; then
    rm -rf "$TARGET_SKILL"
  fi
  ln -s "$SKILL_SOURCE" "$TARGET_SKILL"
  echo "✅ Linked skill: $TARGET_SKILL -> $SKILL_SOURCE"
done

# 3. Link Claude Code slash command (/agy) and launch guard hook
CLAUDE_CMD_DIR="$CLAUDE_HOME/commands"
mkdir -p "$CLAUDE_CMD_DIR"
TARGET_CMD="$CLAUDE_CMD_DIR/agy.md"
if [[ -L "$TARGET_CMD" || -f "$TARGET_CMD" ]]; then
  rm -f "$TARGET_CMD"
fi
ln -s "$CMD_SOURCE" "$TARGET_CMD"
echo "✅ Linked Claude command: $TARGET_CMD -> $CMD_SOURCE"

CLAUDE_HOOK_DIR="$CLAUDE_HOME/hooks"
mkdir -p "$CLAUDE_HOOK_DIR"
TARGET_HOOK="$CLAUDE_HOOK_DIR/agy-launch-guard.mjs"
if [[ -L "$TARGET_HOOK" || -f "$TARGET_HOOK" ]]; then
  rm -f "$TARGET_HOOK"
fi
ln -s "$HOOK_SOURCE" "$TARGET_HOOK"
echo "✅ Linked Claude PreToolUse hook: $TARGET_HOOK -> $HOOK_SOURCE"
echo "   To enable it, register 'node $CLAUDE_HOME/hooks/agy-launch-guard.mjs' under hooks.PreToolUse in $CLAUDE_HOME/settings.json (see README.md)."

# 4. Validate installation
echo ""
echo "🔍 Validating installation..."
"$TARGET_BIN" --version
echo ""
"$TARGET_BIN" setup

echo ""
echo "🎉 Installation completed successfully!"
