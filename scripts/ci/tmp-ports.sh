#!/usr/bin/env bash
# Counts the machine's TCP connections by state every 2 s while the suite runs.
set -u
netsh int ipv4 show dynamicport tcp
powershell -NoProfile -Command 'while ($true) { $n = netstat -ano -p tcp; $l = $n | Select-String "127.0.0.1"; "{0} all={1} timewait={2} established={3}" -f (Get-Date -Format HH:mm:ss), $l.Count, ($l | Select-String "TIME_WAIT").Count, ($l | Select-String "ESTABLISHED").Count; Start-Sleep 2 }' > ports.log 2>&1 &
sampler=$!
cd packages/coc
npx vitest run test/conformance/rust-front-services.conformance.test.ts test/conformance/rust-front-chat-turns.conformance.test.ts test/conformance/rust-front-chat-timers.conformance.test.ts test/conformance/rust-front-pr-watches.conformance.test.ts test/conformance/rust-front-opened-pull-requests.conformance.test.ts test/conformance/rust-front-schedule-runs.conformance.test.ts test/conformance/rust-front-pull-requests.conformance.test.ts test/conformance/rust-front-projects.conformance.test.ts test/conformance/rust-front-repo-status.conformance.test.ts test/conformance/rust-front-remote-repos.conformance.test.ts test/conformance/rust-front-project-changes.conformance.test.ts test/conformance/rust-front-project-replies.conformance.test.ts test/conformance/rust-front-project-messages.conformance.test.ts test/conformance/rust-front-repo-changes.conformance.test.ts test/conformance/rust-front-chat-list-layout.conformance.test.ts test/conformance/rust-front-saved-environments.conformance.test.ts test/conformance/rust-front-terminals.conformance.test.ts test/conformance/rust-front-voice.conformance.test.ts test/conformance/rust-front-remote-servers.conformance.test.ts test/conformance/rust-front-devices.conformance.test.ts test/conformance/rust-front-mcp-servers.conformance.test.ts test/conformance/rust-front-dream-cards.conformance.test.ts test/conformance/rust-front-cli-sessions.conformance.test.ts test/conformance/rust-front-chat-programs.conformance.test.ts test/conformance/rust-front-settings.conformance.test.ts test/conformance/rust-front-server-info.conformance.test.ts test/conformance/rust-front-own- > ../../tests.log 2>&1
kill "$sampler"
cd ../..
grep -E " FAIL |Tests  |Test Files|not reachable" tests.log | head -40
echo "== server errors"; cat packages/coc/front-*.log 2>/dev/null | grep -E "not reachable|os error|upstream" | sed -E 's/[0-9]{5}/N/g' | sort | uniq -c | sort -rn | head -40
echo "== ports"; awk 'NR%5==1' ports.log
echo "== most"; sort -t= -k3 -n ports.log | sort -k3 -t' ' -V | tail -2
true
