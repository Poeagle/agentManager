#!/usr/bin/env bash

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/agentmanager-deploy-test.XXXXXX")"
trap 'rm -rf -- "$TMP"' EXIT

SOURCE="$TMP/source"
INSTALL="$TMP/install"
BIN="$TMP/bin"
mkdir -p "$SOURCE/bin" "$SOURCE/scripts" "$SOURCE/server/dist" "$SOURCE/dashboard/dist" \
  "$INSTALL/server/dist" "$INSTALL/dashboard/dist" "$INSTALL/bin" "$BIN"

cp "$ROOT/scripts/deploy-dev.sh" "$SOURCE/scripts/deploy-dev.sh"
cp "$ROOT/package.json" "$SOURCE/package.json"
if AGENTMANAGER_INSTALL_DIR="$INSTALL" bash "$SOURCE/scripts/deploy-dev.sh" >"$TMP/missing.log"; then exit 1; fi
grep -q 'Agents installation not found' "$TMP/missing.log"
printf 'previous-server\n' > "$INSTALL/server/dist/index.js"
printf 'previous-dashboard\n' > "$INSTALL/dashboard/dist/index.html"
printf 'old\n' > "$SOURCE/server/dist/index.js"
printf 'old\n' > "$SOURCE/dashboard/dist/index.html"

cat > "$BIN/build" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'build\n' >> "$TEST_LOG"
if [ "${BUILD_FAIL:-0}" = "1" ]; then exit 1; fi
printf 'new-server\n' > "$TEST_SOURCE/server/dist/index.js"
printf 'new-dashboard\n' > "$TEST_SOURCE/dashboard/dist/index.html"
EOF
cat > "$BIN/node" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'node %s\n' "$*" >> "$TEST_LOG"
exit "${NODE_CHECK_FAIL:-0}"
EOF
cat > "$BIN/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'curl %s\n' "$*" >> "$TEST_LOG"
exit "${HEALTH_FAIL:-0}"
EOF
cat > "$BIN/git" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '0123456\n'
EOF
cat > "$BIN/launchctl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'launchctl %s\n' "$*" >> "$TEST_LOG"
[ "${1:-}" = "print" ] && exit "${LAUNCHD_MISSING:-0}"
exit 0
EOF
cat > "$INSTALL/bin/agentmanager" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s %s %s %s\n' "$0" "$*" "$(cat "$AGENTMANAGER_INSTALL_DIR/server/dist/index.js")" \
  "$(cat "$AGENTMANAGER_INSTALL_DIR/dashboard/dist/index.html")" >> "$TEST_LOG"
test "$*" = restart
if [ "$0" = "$TEST_SOURCE/bin/agentmanager" ]; then
  test "$LAUNCHD_MISSING" = 0
  exec bash "$TEST_SOURCE/bin/cli" restart
fi
EOF
printf '#!/usr/bin/env bash\nexit 0\n' > "$BIN/sleep"
chmod +x "$BIN/sleep" "$BIN/build" "$BIN/node" "$BIN/curl" "$BIN/git" "$BIN/launchctl" "$INSTALL/bin/agentmanager" "$SOURCE/scripts/deploy-dev.sh"

cp "$INSTALL/bin/agentmanager" "$SOURCE/bin/agentmanager"
cp "$ROOT/bin/agentmanager" "$SOURCE/bin/cli"

run() {
  : > "$TMP/log"
  HOME="$TMP" TMPDIR="$TMP" PATH="$BIN:$PATH" TEST_LOG="$TMP/log" TEST_SOURCE="$SOURCE" \
    BUILD_FAIL="${BUILD_FAIL:-0}" NODE_CHECK_FAIL="${NODE_CHECK_FAIL:-0}" HEALTH_FAIL="${HEALTH_FAIL:-0}" LAUNCHD_MISSING="${LAUNCHD_MISSING:-0}" \
    AGENTMANAGER_INSTALL_DIR="$INSTALL" AGENTMANAGER_BUILD_CMD="$BIN/build" PORT=42010 "$SOURCE/scripts/deploy-dev.sh"
}

if BUILD_FAIL=1 run 2>"$TMP/build-failure.err"; then exit 1; fi
test "$(cat "$INSTALL/server/dist/index.js")" = previous-server
test "$(cat "$INSTALL/dashboard/dist/index.html")" = previous-dashboard
test "$(grep -c 'agentmanager restart' "$TMP/log")" -eq 0

if NODE_CHECK_FAIL=1 run >"$TMP/syntax-failure.log" 2>"$TMP/syntax-failure.err"; then exit 1; fi
test "$(cat "$INSTALL/server/dist/index.js")" = previous-server
test "$(grep -c 'agentmanager restart' "$TMP/log")" -eq 0
grep -q 'invalid JavaScript' "$TMP/syntax-failure.log"

# Run the checkout CLI against a simulated launchd job, observing both builds at restart.
run >"$TMP/success.log"
test "$(cat "$INSTALL/server/dist/index.js")" = new-server
test "$(cat "$INSTALL/dashboard/dist/index.html")" = new-dashboard
test "$(grep 'agentmanager restart' "$TMP/log")" = "$SOURCE/bin/agentmanager restart new-server new-dashboard"
grep -q '^launchctl print ' "$TMP/log"
test "$(grep -c 'launchctl kickstart' "$TMP/log")" -eq 1
grep -q 'Deploy complete' "$TMP/success.log"

printf 'previous-server\n' > "$INSTALL/server/dist/index.js"
printf 'previous-dashboard\n' > "$INSTALL/dashboard/dist/index.html"
if HEALTH_FAIL=1 run >"$TMP/health-failure.log" 2>"$TMP/health-failure.err"; then exit 1; fi
test "$(cat "$INSTALL/server/dist/index.js")" = previous-server
test "$(cat "$INSTALL/dashboard/dist/index.html")" = previous-dashboard
test "$(grep 'agentmanager restart' "$TMP/log")" = "$SOURCE/bin/agentmanager restart new-server new-dashboard
$SOURCE/bin/agentmanager restart previous-server previous-dashboard"
test "$(grep -c 'launchctl kickstart' "$TMP/log")" -eq 2
grep -q 'Previous build restored' "$TMP/health-failure.log"

LAUNCHD_MISSING=1 run >"$TMP/fallback.log"
test "$(grep 'agentmanager restart' "$TMP/log")" = "$INSTALL/bin/agentmanager restart new-server new-dashboard"
grep -q 'Deploy complete' "$TMP/fallback.log"
