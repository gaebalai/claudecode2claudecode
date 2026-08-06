#!/usr/bin/env bash
# Build c2c and optionally wire a project to it.
#
#   bash install.sh                     # deps + build + smoke test
#   bash install.sh --wire /path/to/repo   # ... and write that repo's .mcp.json
#
# dist/ is gitignored, so re-run this after every clone or pull on a new machine.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

command -v node >/dev/null || { echo "node not found"; exit 1; }
echo "node $(node -v)"

if [ -f package-lock.json ]; then
  npm ci --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi

npx tsc
[ -f dist/index.js ] || { echo "build produced no dist/index.js"; exit 1; }
echo "built $HERE/dist/index.js"

echo "running e2e test..."
node test/e2e.mjs | tail -3

if [ "${1:-}" = "--wire" ]; then
  TARGET="${2:?usage: install.sh --wire /path/to/project}"
  [ -d "$TARGET" ] || { echo "no such directory: $TARGET"; exit 1; }
  MCP="$TARGET/.mcp.json"
  if [ -e "$MCP" ]; then
    echo "REFUSING to overwrite existing $MCP — merge the c2c entry by hand (see README.md)."
    exit 1
  fi
  printf '%s\n' \
    '{' \
    '  "mcpServers": {' \
    '    "c2c": {' \
    '      "command": "node",' \
    "      \"args\": [\"$HERE/dist/index.js\"]," \
    '      "timeout": 660000,' \
    '      "env": {' \
    '        "C2C_ID": "${C2C_ID:-}",' \
    '        "C2C_ROLE": "${C2C_ROLE:-}",' \
    '        "C2C_DESC": "${C2C_DESC:-}",' \
    '        "C2C_PATH": "${CLAUDE_PROJECT_DIR:-.}"' \
    '      }' \
    '    }' \
    '  }' \
    '}' > "$MCP"
  echo "wrote $MCP"
  echo "Now add  \"enabledMcpjsonServers\": [\"c2c\"]  to $TARGET/.claude/settings.local.json,"
  echo "or approve the server once when you next start Claude Code there."
fi

echo "done."
