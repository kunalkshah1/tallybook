#!/bin/bash
set -e

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
URL="http://127.0.0.1:1420/"

cd "$REPO_DIR"

# Load nvm if present so node/corepack are available when double-clicked from Finder
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  source "$HOME/.nvm/nvm.sh"
fi

# If already running on port 1420, just open the browser
if lsof -iTCP:1420 -sTCP:LISTEN -t >/dev/null 2>&1; then
  echo "TallyBook Dev is already running at $URL"
  open "$URL"
  exit 0
fi

# Ensure dependencies exist
if [ ! -d "node_modules" ]; then
  echo "Installing dependencies..."
  corepack pnpm install
fi

echo "Starting TallyBook Dev (branch: $(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown))..."
echo "Keep this window open while using TallyBook. Press Ctrl+C to stop."
echo "Data is saved separately in your browser's IndexedDB under $URL"

(
  for _ in $(seq 1 30); do
    if lsof -iTCP:1420 -sTCP:LISTEN -t >/dev/null 2>&1; then
      open "$URL"
      exit 0
    fi
    sleep 0.3
  done
) &

exec corepack pnpm dev
