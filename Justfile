set shell := ["bash", "-uc"]

port := env("KITH_PORT", "8787")
url := "http://127.0.0.1:" + port

# Show the available commands
default:
    @just --list

# Start Kith (installs changed dependencies and rebuilds changed screens first) and open it in the browser
start:
    @echo "Kith Crew: {{url}}"
    @( for i in $(seq 1 120); do curl -fsS "{{url}}/api/health" >/dev/null 2>&1 && break; sleep 0.5; done; \
       if command -v xdg-open >/dev/null 2>&1; then xdg-open "{{url}}" >/dev/null 2>&1 || true; \
       elif command -v open >/dev/null 2>&1; then open "{{url}}" >/dev/null 2>&1 || true; fi ) &
    @npm start

# Install or update Kith: check Git and Node.js, install packages, build, and offer Chromium for page previews
setup:
    ./scripts/install.sh

# Types, lint and tests (run before merging)
check:
    npm run typecheck && npm run lint && npm test
