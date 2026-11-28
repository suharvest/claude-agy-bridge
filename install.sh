#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_SOURCE="$SCRIPT_DIR/bin/agy-bridge"
SKILL_SOURCE="$SCRIPT_DIR/skills/agy-bridge"
CMD_SOURCE="$SCRIPT_DIR/commands/agy.md"
HOOK_SOURCE="$SCRIPT_DIR/hooks/agy-launch-guard.mjs"

echo "=================================================="
echo " 🛡️  Installing claude-agy-bridge"
echo "=================================================="

# Ensure executable scripts have +x
chmod +x "$BIN_SOURCE" "$HOOK_SOURCE"

# 1. Determine target binary directory
if [[ -n "${PREFIX:-}" && -d "$PREFIX/bin" ]]; then
  TARGET_BIN_DIR="$PREFIX/bin"
elif [[ -d "$HOME/.local/bin" ]]; then
  TARGET_BIN_DIR="$HOME/.local/bin"
else
  TARGET_BIN_DIR="$HOME/.local/bin"
  mkdir -p "$TARGET_BIN_DIR"
fi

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

# 2. Link Claude Code and Antigravity skills
SKILL_TARGET_BASES=(
  "$HOME/.claude/skills"
  "$HOME/.gemini/antigravity-cli/skills"
)

for SKILL_BASE in "${SKILL_TARGET_BASES[@]}"; do
  PARENT_DIR="$(dirname "$SKILL_BASE")"
  if [[ -d "$PARENT_DIR" ]]; then
    mkdir -p "$SKILL_BASE"
    TARGET_SKILL="$SKILL_BASE/agy-bridge"
    if [[ -L "$TARGET_SKILL" || -d "$TARGET_SKILL" ]]; then
      rm -rf "$TARGET_SKILL"
    fi
    ln -s "$SKILL_SOURCE" "$TARGET_SKILL"
    echo "✅ Linked skill: $TARGET_SKILL -> $SKILL_SOURCE"
  fi
done

# 3. Link Claude Code slash command (/agy) and launch guard hook
if [[ -d "$HOME/.claude" ]]; then
  CLAUDE_CMD_DIR="$HOME/.claude/commands"
  mkdir -p "$CLAUDE_CMD_DIR"
  TARGET_CMD="$CLAUDE_CMD_DIR/agy.md"
  if [[ -L "$TARGET_CMD" || -f "$TARGET_CMD" ]]; then
    rm -f "$TARGET_CMD"
  fi
  ln -s "$CMD_SOURCE" "$TARGET_CMD"
  echo "✅ Linked Claude command: $TARGET_CMD -> $CMD_SOURCE"

  CLAUDE_HOOK_DIR="$HOME/.claude/hooks"
  mkdir -p "$CLAUDE_HOOK_DIR"
  TARGET_HOOK="$CLAUDE_HOOK_DIR/agy-launch-guard.mjs"
  if [[ -L "$TARGET_HOOK" || -f "$TARGET_HOOK" ]]; then
    rm -f "$TARGET_HOOK"
  fi
  ln -s "$HOOK_SOURCE" "$TARGET_HOOK"
  echo "✅ Linked Claude PreToolUse hook: $TARGET_HOOK -> $HOOK_SOURCE"
  echo "   To enable it, register 'node ~/.claude/hooks/agy-launch-guard.mjs' under hooks.PreToolUse in ~/.claude/settings.json (see README.md)."
fi

# 4. Validate installation
echo ""
echo "🔍 Validating installation..."
"$TARGET_BIN" --version
echo ""
"$TARGET_BIN" setup

echo ""
echo "🎉 Installation completed successfully!"
