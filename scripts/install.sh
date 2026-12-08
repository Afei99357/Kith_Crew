#!/usr/bin/env bash
# Install or update Kith: check Git and Node.js, install packages, build, and offer Chromium for
# page previews.
set -euo pipefail
cd "$(dirname "$0")/.."

command -v git >/dev/null || { echo "Please install Git 2.38 or newer first."; exit 1; }
# Kith checks each merge with git merge-tree --write-tree (Git 2.38); Kith refuses to start without it.
git_version=$(git --version | sed -nE 's/^git version ([0-9]+)\.([0-9]+).*/\1 \2/p')
if [ -n "$git_version" ]; then
  read -r git_major git_minor <<<"$git_version"
  if [ "$git_major" -lt 2 ] || { [ "$git_major" -eq 2 ] && [ "$git_minor" -lt 38 ]; }; then
    echo "Git $git_major.$git_minor is too old; Kith needs 2.38 or newer."
    [ "$(uname)" = Darwin ] && echo "On macOS: brew install git (Homebrew), or update the Command Line Tools (softwareupdate --list)."
    exit 1
  fi
fi
command -v node >/dev/null || { echo "Please install Node.js 22.18 or newer first."; exit 1; }
# Kith needs Node's built-in SQLite (22.13) and TypeScript type stripping on by default (22.18) for its sandbox and renderer processes.
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 23 || (a === 23 && b >= 6) || (a === 22 && b >= 18) ? 0 : 1)' ||
  { echo "Node.js $(node --version) is too old; Kith needs 22.18 or newer."; exit 1; }

npm ci
npm run build

./scripts/setup-chromium.sh

echo
echo "Done. Start Kith with: npm start   (or: just start, if you have just installed)"
echo "Then open http://localhost:8787"
