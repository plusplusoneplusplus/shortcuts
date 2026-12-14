// Generates golden.json from the TypeScript Codex app-server connection this
// Rust port replaced (`CodexAppServerConnection` in
// packages/coc-agent-sdk/src/codex-app-server-client.ts at a07ba6dc):
//   git worktree add <tmp> a07ba6dc && npm run build -w packages/coc-agent-sdk there, then
//   node generate-golden.cjs golden.json <tmp>/packages/coc-agent-sdk/dist/codex-app-server-client.js
// Every scenarios.json entry runs against a real child (../acp/fake-agent.cjs).
// rust/core/tests/codex_app_server.rs replays the goldens against the native
// connection and packages/coc-native/test/codex-app-server-boundary.test.ts
// through the wrapper. Run on Linux: `platforms: ['unix']` scenarios need
// POSIX signals.
'use strict';
const fs = require('fs');
const path = require('path');
const { replay, scenarios } = require('./replay.cjs');

(async () => {
    const impl = require(path.resolve(process.argv[3]));
    const golden = {};
    for (const [name, scenario] of Object.entries(scenarios())) {
        golden[name] = await replay(impl, name, scenario);
    }
    fs.writeFileSync(process.argv[2], JSON.stringify(golden, null, 2) + '\n');
})().catch(err => { console.error(err); process.exit(1); });
