#!/usr/bin/env bash
# Part of `just setup`: offers Chromium, which lets page agents look at their pages and Kith check
# their layout; Kith works without it. KITH_INSTALL_CHROMIUM=1 or 0 answers without asking.
set -euo pipefail
cd "$(dirname "$0")/.."

ready="Chromium for page previews: ready."
failed="Chromium could not be installed or started: a system library may be missing, or Chromium's sandbox could not start (some systems restrict user namespaces). Kith works without it. On Debian or Ubuntu, missing libraries can be added with: sudo npx playwright-core install-deps chromium"

# The check's reason is its one line on stdout; Node's own warnings on stderr are left out.
if reason="$(node scripts/renderer-check.mjs 2>/dev/null)"; then
  echo "$ready"
  exit 0
fi
# Installed but it cannot start: installing again would not help, so say why instead of asking.
if ! grep -qi "executable doesn't exist" <<<"$reason"; then
  echo "$failed"
  echo "The error: ${reason:-the check stopped without saying why.}"
  exit 0
fi

answer="${KITH_INSTALL_CHROMIUM:-}"
if [ -z "$answer" ] && [ -t 0 ]; then
  read -r -p "Install Chromium (about 100 MB) so page agents can look at their pages before you do? [y/N] " answer || answer=""
fi
case "$answer" in
  y | Y | yes | 1)
    if node node_modules/playwright-core/cli.js install --only-shell chromium && node scripts/renderer-check.mjs; then
      echo "$ready"
    else
      echo "$failed"
    fi
    ;;
  *)
    echo "Skipped Chromium. Kith works without it; page previews stay off. Run just setup again to add it."
    ;;
esac
